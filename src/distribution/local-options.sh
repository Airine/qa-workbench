instance=''
profile=''
agent=''
if (( $# )); then
  if [[ "$1" != --connect || $# -lt 2 || ! "$2" =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]]; then
    echo 'Usage: install.sh [--connect INSTANCE [--agent AGENT] [--profile PROFILE]]' >&2; exit 2
  fi
  instance="$2"
  shift 2
  while (( $# )); do
    if [[ "$1" == --profile && $# -ge 2 && -n "$2" && ${#2} -le 160 && ! "$2" =~ [[:cntrl:]] ]]; then
      profile="$2"
      shift 2
    elif [[ "$1" == --agent && $# -ge 2 && "$2" =~ ^[a-z0-9][a-z0-9_-]{0,39}$ ]]; then
      agent="$2"
      shift 2
    else
      echo 'Usage: install.sh [--connect INSTANCE [--agent AGENT] [--profile PROFILE]]' >&2; exit 2
    fi
  done
fi
