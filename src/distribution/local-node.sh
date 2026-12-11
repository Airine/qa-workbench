runner_node=__WORKBENCH_NODE__
usable_runner_node() {
  [[ -f "$1" && -x "$1" ]] || return 1
  local checked
  checked=$("$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);if(a>24||(a===24&&b>=5))process.stdout.write("ready")' </dev/null 2>/dev/null) && [[ "$checked" == ready ]]
}
if ! usable_runner_node "$runner_node"; then
  runner_node=''
  while IFS= read -r candidate; do
    if [[ -n "$candidate" && "$candidate" != /* ]]; then candidate="$PWD/$candidate"; fi
    if usable_runner_node "$candidate"; then runner_node="$candidate"; break; fi
  done < <(type -ap node || true; printf '%s\n' /opt/homebrew/opt/node@24/bin/node /usr/local/opt/node@24/bin/node /usr/local/bin/node /usr/bin/node)
  if [[ -z "$runner_node" ]]; then
    echo 'Install Node.js 24.5 or later on this runner, then retry.' >&2
    exit 1
  fi
fi
export PATH="${runner_node%/*}${PATH:+:$PATH}"
