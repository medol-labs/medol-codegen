#!/bin/sh
# MEDOL launcher v2 minimum v1
# Local project launcher. Only the default diff baseline needs Git.
set -eu
usage() {
    cat <<'HELP'
Usage: ./medol <command>
  init [DomainName]             Initialize the current directory locally
  status                        Show project files, reviews and tool images
  studio [--diff] | validate    Edit (optionally with HEAD impact) or validate
  export [--upgrade] | i18n [locale]
  diff [--upgrade] [--base previous-export.json] [--json]
  context [Context[.Slice] | ID] [--diff | --base FILE] [--json]
  sync                          Export and generate all enabled targets
  check                         Validate and verify without writing
  generate [--dry-run] [--target NAME]
  doctor | verify               Check hashes or re-render (optional --target NAME)
  ownership FILE                Explain file ownership
  adopt [--refresh | --apply] [--dry-run]
  upgrade --prepare             Export with candidate tools and start review
  upgrade [--dry-run | --review | --refresh | --apply]
  upgrade --review | --refresh  Also accepts --revisit FILE...
HELP
}
action=${1:-help}
case "$action" in
    help|-h|--help) usage; exit 0 ;;
    init)
        shift
        [ "$#" -le 1 ] || { usage >&2; exit 2; }
        exec docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/workspace:rw" \
            medol-codegen:p3.3 gen init "$@" ;;
    status|sync|check|studio|validate|export|i18n|adopt|generate|ownership|doctor|verify|upgrade|diff|context) shift ;;
    *) usage >&2; exit 2 ;;
esac
cd "$(dirname "$0")"
config=.medol/medol.yml
lock=.medol/medol.lock
test -f "$config" || { echo "Missing $config" >&2; exit 1; }
candidate=false
if [ "$action" = upgrade ]; then candidate=true; fi
if [ "$action" = export ] && [ "${1:-}" = --upgrade ]; then candidate=true; shift; fi
if [ "$action" = diff ] && [ "${1:-}" = --upgrade ]; then candidate=true; shift; fi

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
# Completed adoption may retain its local review alongside a project lock.
pending='.medol/upgrade/review.json .medol/generating'
if [ ! -f "$lock" ]; then pending="$pending .medol/adoption/review.json"; fi
case "$action" in
    validate|doctor|verify|ownership|diff|check|context) mode=ro ;;
    generate|adopt|upgrade) for arg in "$@"; do if [ "$arg" = --dry-run ]; then mode=ro; fi; done ;;
esac
run() {
    exec docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/workspace:$mode" "$@"
}
case "$action" in
    status)
        echo "launcher: v2"
        [ "$#" -eq 0 ] || exit 2
        for file in .medol/source.medol .medol/codegen-model.json "$lock"; do
            if [ -f "$file" ]; then echo "present $file"; else echo "missing $file"; fi
        done
        for file in $pending; do
            if [ -e "$file" ]; then echo "pending $file"; fi
        done
        for key in editorImage exporterImage generatorImage; do
            active=$(image "$key")
            configured=$(candidate=true image "$key")
            printf '%s: %s' "$key" "$active"
            if [ "$active" != "$configured" ]; then printf ' (candidate: %s)' "$configured"; fi
            printf '\n'
        done ;;
    check)
        [ "$#" -eq 0 ] || exit 2
        exporter=$(image exporterImage)
        generator=$(image generatorImage)
        (run "$exporter" validate /workspace)
        run "$generator" gen verify ;;
    sync|upgrade)
        generator=$(image generatorImage)
        if [ "$action" = upgrade ] && [ "${1:-}" != --prepare ]; then
            run "$generator" gen upgrade "$@"
        fi
        if [ "$action" = upgrade ]; then
            shift
            [ -f "$lock" ] || { echo 'Upgrade requires a locked project' >&2; exit 1; }
        fi
        [ "$#" -eq 0 ] || { usage >&2; exit 2; }
        for file in $pending; do
            [ ! -e "$file" ] || { echo "Resolve $file before exporting" >&2; exit 1; }
        done
        if [ "$action" = sync ] && [ -f "$lock" ]; then
            for key in editorImage exporterImage generatorImage; do
                active=$(image "$key")
                configured=$(candidate=true image "$key")
                [ "$active" = "$configured" ] || { echo "Changed $key: run ./medol upgrade --prepare" >&2; exit 1; }
            done
        fi
        exporter=$(image exporterImage)
        (run "$exporter" export /workspace)
        if [ "$action" = upgrade ]; then run "$generator" gen upgrade --review; fi
        run "$generator" gen generate ;;
    context)
        tool=$(image generatorImage)
        count=$#
        head=false
        base=false
        while [ "$count" -gt 0 ]; do
            arg=$1; shift
            case "$arg" in
                --diff) head=true ;;
                --base|--base=*) base=true; set -- "$@" "$arg" ;;
                *) set -- "$@" "$arg" ;;
            esac
            count=$((count - 1))
        done
        if [ "$head" = true ]; then
            [ "$base" = false ] || { usage >&2; exit 2; }
            git show HEAD:./.medol/codegen-model.json | run -i "$tool" gen context "$@" --base -
        else
            run "$tool" gen context "$@"
        fi ;;
    diff)
        tool=$(image generatorImage)
        for arg in "$@"; do
            case "$arg" in --base|--base=*) run "$tool" gen diff "$@" ;; esac
        done
        git show HEAD:./.medol/codegen-model.json | run -i "$tool" gen diff --base - "$@" ;;
    studio)
        tool=$(image editorImage)
        if [ "$#" -eq 1 ] && [ "$1" = --diff ]; then
            generator=$(image generatorImage)
            report=$(mktemp)
            trap 'rm -f "$report"' EXIT
            git show HEAD:./.medol/codegen-model.json |
                (mode=ro; run -i "$generator" gen diff --base - --json) > "$report"
            (run -v "$report:/tmp/medol-impact.json:ro" -e MEDOL_PROJECT_IMPACT=/tmp/medol-impact.json \
                -p "127.0.0.1:${MEDOL_PORT:-5172}:5172" "$tool" open)
            exit 0
        fi
        [ "$#" -eq 0 ] || exit 2
        run -p "127.0.0.1:${MEDOL_PORT:-5172}:5172" "$tool" open ;;
    validate|export|i18n)
        if [ "$action" = i18n ]; then [ "$#" -le 1 ] || exit 2; else [ "$#" -eq 0 ] || exit 2; fi
        tool=$(image exporterImage)
        run "$tool" "$action" /workspace "$@" ;;
    *)
        tool=$(image generatorImage)
        run "$tool" gen "$action" "$@" ;;
esac
