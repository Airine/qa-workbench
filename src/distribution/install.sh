#!/usr/bin/env bash
set -euo pipefail
main() {
umask 077
# __OPTIONS__
case "$(uname -s)" in Darwin|Linux) ;; *) echo "Use a macOS or Linux runner host." >&2; exit 1;; esac
# __NODE_SETUP__
command -v unzip >/dev/null || { echo "Install unzip, then run the installer again." >&2; exit 1; }
bindir="${HOME}/.local/bin"
mkdir -p "$bindir"
entry="$bindir/qa-runner"
if [[ -e "$entry" || -L "$entry" ]]; then
  if [[ ! -f "$entry" || -L "$entry" ]] || ! head -n 2 "$entry" | grep -Fxq '# QA Workbench runner launcher'; then
    echo "A different program already uses $entry." >&2; exit 1
  fi
fi
# __PREPARE_RUNTIME__
staged=$(mktemp "$bindir/.qa-runner.XXXXXXXX")
trap 'rm -f "$staged"' EXIT
cat > "$staged" <<'QA_WORKBENCH_LAUNCHER'
# __LAUNCHER__
QA_WORKBENCH_LAUNCHER
chmod 700 "$staged"
mv -f "$staged" "$entry"
echo "Installed $entry"
# __NEXT_STEPS__
}
main "$@"
