# shellcheck shell=bash
# Answers the Chrome questions that browser-start, scratch-chrome, ports and
# setup share. Each script sources this file and keeps only its own decisions.

# How long chrome_wait waits for Chrome to answer, in seconds.
chrome_wait_seconds=${CHROME_WAIT_SECONDS:-15}

# The plugin's own folder. It stays apart from ~/.agent-browser, which
# agent-browser fills with its session files.
plugin_dir=$HOME/.config/agent-browser

# Each persistent profile is a directory here, named by its chromeProfile.
# shellcheck disable=SC2034 # the scripts that source this file read it
profiles_dir=$plugin_dir/profiles

# The port registry: one "<port> <chromeProfile>" line per repo. ports keeps
# it, and setup reads it before it claims a port.
registry=$plugin_dir/ports

# Says what check_name allows, for a message.
# shellcheck disable=SC2034 # the scripts that source this file read it
name_rule='A profile name holds only lowercase letters, digits, ".", "_" and "-", such as "people-matcher".'

# Succeeds when the name may name a profile. The name becomes a directory
# under ~/.config/agent-browser/profiles, so it is neither . nor .. and holds
# no slash. It is a field in a registry line, so it holds no space. It holds no
# capitals, because the Mac's disk ignores case: MyRepo and myrepo would share
# one profile directory, but get two registry lines and two ports.
check_name() {
  case $1 in
    "" | . | .. | *[!abcdefghijklmnopqrstuvwxyz0123456789._-]*) return 1 ;;
  esac
}

# Prints the port the registry gives the profile, or nothing.
port_for_name() {
  [ ! -f "$registry" ] || awk -v name="$1" '$2 == name { print $1; exit }' "$registry"
}

# Prints the profile the registry gives the port to, or nothing.
name_for_port() {
  [ ! -f "$registry" ] || awk -v port="$1" '$1 == port { print $2; exit }' "$registry"
}

# Fails, with a message, when jq is missing. jq reads and writes every JSON
# file the scripts touch.
need_jq() {
  command -v jq >/dev/null && return 0
  echo "jq is missing. macOS 15 and later ship it as /usr/bin/jq. On an older Mac, install it, such as with: brew install jq" >&2
  return 1
}

# Reads agent-browser.json, the file at $1, into sidecar_port and
# sidecar_name. cdp may be a string or a number. Fails, with the reason on
# stderr, when the file is not a JSON object, names no cdp port, or names a
# chromeProfile that fails check_name.
read_sidecar() {
  need_jq || return 1
  if ! sidecar_port=$(jq -r '.cdp // "" | tostring' "$1" 2>/dev/null); then
    echo "$1 is not a JSON object." >&2
    return 1
  fi
  sidecar_name=$(jq -r '.chromeProfile // "" | tostring' "$1")
  case $sidecar_port in
    "" | *[!0123456789]*)
      echo "$1 names no cdp port." >&2
      return 1
      ;;
  esac
  if ! check_name "$sidecar_name"; then
    echo "$1 needs a chromeProfile that names one directory under ~/.config/agent-browser/profiles. $name_rule" >&2
    return 1
  fi
}

# Writes agent-browser.json, the file at $1, for the port $2 and the profile
# $3. agent-browser reads contentBoundary; the scripts read the other two.
write_sidecar() {
  jq -n --arg cdp "$2" --arg name "$3" \
    '{cdp: $cdp, contentBoundary: true, chromeProfile: $name}' >"$1"
}

# Succeeds when the session runs in the container, not on the Mac: when
# AGENT_BROWSER_CDP is set, even to nothing, or the OS is not macOS. The
# container reaches the Mac's Chrome through AGENT_BROWSER_CDP, and never
# launches Chrome itself.
in_container() {
  [ -n "${AGENT_BROWSER_CDP+set}" ] || [ "$(uname)" != Darwin ]
}

# Says why in_container counts the session as the container, for a message.
# shellcheck disable=SC2034 # the scripts that source this file read it
container_rule="this session counts as the container: AGENT_BROWSER_CDP is set, or the OS is not macOS"

# Succeeds when Chrome's DevTools endpoint answers on the port.
chrome_answers() {
  cdp_answers "http://127.0.0.1:$1"
}

# Succeeds when Chrome's DevTools endpoint answers at the base URL, such as
# http://host.docker.internal:10082. It waits up to 10s, because a Chrome that
# browser-share forwards over a slow network, such as airplane Wi-Fi, takes
# about 4s to answer. A port that nothing holds still fails at once.
cdp_answers() {
  curl -sf --max-time 10 "$1/json/version" >/dev/null
}

# Succeeds when no program at all holds the port. curl exits 7 only when
# nothing accepts the connection. Any other exit means a program holds the
# port, even one that times out or replies without HTTP.
port_unused() {
  local status=0
  curl -s --max-time 1 "http://127.0.0.1:$1/" >/dev/null || status=$?
  [ "$status" -eq 7 ]
}

# Prints the command line of the Chrome browser process on the port, or fails
# when none shows in ps.
chrome_on_port() {
  local line
  line=$(chrome_processes command= | lines_with_flag "--remote-debugging-port=$1" | head -n 1)
  [ -n "$line" ] && echo "$line"
}

# Succeeds when the command line runs Chrome on the profile directory. It
# matches the path exactly, so a path that contains " --" still matches.
chrome_runs_profile() {
  [ -n "$(echo "$1" | lines_with_flag "--user-data-dir=$2" "--user-data-dir=$2/")" ]
}

# Prints the profile directory a command line names, for a message. It prints
# nothing for Chrome's default profile. A path that contains " --" comes out
# cut short, so compare paths with chrome_runs_profile instead.
chrome_profile_of() {
  case $1 in
    *--user-data-dir=*)
      local profile=${1#*--user-data-dir=}
      echo "${profile%% --*}"
      ;;
  esac
}

# Prints the PID of each Chrome browser process on the profile directory.
chrome_pids_on_profile() {
  chrome_processes pid=,command= | lines_with_flag "--user-data-dir=$1" | awk '{ print $1 }'
}

# Prints the PID of the Chrome browser process on the port and profile
# directory, or fails when ps shows none.
chrome_pid_on() {
  local pid
  pid=$(chrome_processes pid=,command= | lines_with_flag "--remote-debugging-port=$1" |
    lines_with_flag "--user-data-dir=$2" "--user-data-dir=$2/" | awk 'NR == 1 { print $1 }')
  [ -n "$pid" ] && echo "$pid"
}

# Succeeds when a client holds a connection to the port, as each agent-browser
# helper does. Each rex forward opens its own connection to Chrome per client,
# and holds none while no client uses it.
clients_connected() {
  [ -n "$(lsof -nP -t -iTCP:"$1" -sTCP:ESTABLISHED 2>/dev/null)" ]
}

# Quits the Chrome with the PID, but only while ps shows that PID as the
# Chrome on the port and profile directory. Its PID may have passed to
# another process, or the user may run their own Chrome there now.
quit_chrome() {
  [ "$(chrome_pid_on "$2" "$3")" = "$1" ] || return 0
  kill "$1" 2>/dev/null || true
}

# How long the Chrome that connect opened on a repo's profile may go with no
# client connected, in seconds, before quit-idle quits it.
# shellcheck disable=SC2034 # the scripts that source this file read it
idle_seconds=${BROWSER_IDLE_SECONDS:-1800}
# How often quit-idle looks for connected clients, in seconds.
# shellcheck disable=SC2034 # the scripts that source this file read it
idle_check_seconds=${BROWSER_IDLE_CHECK_SECONDS:-60}
# One file per Chrome that quit-idle watches, named by its port. This is the
# Chrome's mark. It holds "<Chrome PID> <quit-idle PID>". A Chrome with no mark
# was opened by the user or the share watcher, and quit-idle leaves it alone.
idle_dir=$plugin_dir/idle

# Fails, naming the setting, when its value is not a number of seconds above 0.
check_seconds() {
  awk -v v="$2" 'BEGIN { exit !(v ~ /^[0-9]*\.?[0-9]+$/ && v + 0 > 0) }' && return 0
  echo "$1 is \"$2\". Set it to a number of seconds above 0, such as 1800." >&2
  return 1
}

# Prints the number of checks in a row with no client that makes a Chrome
# idle: the idle time $1 / the time between checks $2, rounded up. The
# tolerance keeps 1.1 / 0.1, which comes out as 11.000000000000002, at 11.
idle_checks() {
  awk -v i="$1" -v c="$2" \
    'BEGIN { n = i / c; k = int(n); if (n - k > 1e-9) k++; print (k < 1) ? 1 : k }'
}

# Starts quit-idle in the background for the Chrome on the port $1 and profile
# directory $2. It outlives the Claude session that started it. Does nothing
# when ps does not show that Chrome.
watch_idle_chrome() {
  local pid
  pid=$(chrome_pid_on "$1" "$2") || return 0
  nohup "$(dirname "${BASH_SOURCE[0]}")/quit-idle" "$1" "$2" "$pid" </dev/null >/dev/null 2>&1 &
}

# Starts a new watch for the Chrome on the port $1 and profile directory $2, so
# its idle time counts from 0 again. Does nothing unless its mark names it.
renew_idle_watch() {
  local marked
  read -r marked _ 2>/dev/null <"$idle_dir/$1" || return 0
  [ "$marked" = "$(chrome_pid_on "$1" "$2")" ] || return 0
  watch_idle_chrome "$1" "$2"
}

# Takes the mark off the port, so quit-idle leaves its Chrome running.
keep_chrome() {
  rm -f "$idle_dir/$1"
}

# Prints each port that a running Chrome debugs on.
chrome_debug_ports() {
  chrome_processes command= | grep -oE -- '--remote-debugging-port=[0-9]+' | cut -d= -f2 || true
}

# Opens a new Chrome on the port and profile directory. Further arguments are
# extra Chrome flags. agent-browser skips chrome://newtab and chrome://intro.
# Finding no other tab, its first session opens two blank tabs and abandons
# one, so Chrome starts on a tab it uses. --no-first-run keeps a new profile
# off chrome://intro.
chrome_open() {
  local port=$1 profile=$2
  shift 2
  open -na "Google Chrome" --args --remote-debugging-port="$port" \
    --user-data-dir="$profile" --no-first-run "$@" about:blank
}

# Waits until Chrome answers on the port. Fails after chrome_wait_seconds; the
# caller says why.
chrome_wait() {
  local deadline=$(($(date +%s) + chrome_wait_seconds))
  until chrome_answers "$1"; do
    [ "$(date +%s)" -lt "$deadline" ] || return 1
    sleep 0.5
  done
}

# Prints ps lines, in the given ps format, for each Chrome browser process.
# Chrome's helper processes carry the browser's flags too, plus --type=.
# pgrep cannot print the whole command line, which holds the flags.
chrome_processes() {
  # shellcheck disable=SC2009
  ps -axo "$1" | grep -v -- ' --type=' || true
}

# Keeps the lines from stdin that hold one of the given flags whole: preceded
# by a space, and followed by a space or the end of the line. So port 10082
# does not match --remote-debugging-port=100820.
# The flags reach awk through the environment: as arguments, awk would read
# them as its own options, and -v would expand backslashes in a path.
lines_with_flag() {
  CHROME_FLAGS=$(printf '%s\n' "$@") awk '
    BEGIN {
      n = split(ENVIRON["CHROME_FLAGS"], flags, "\n")
      for (f = 1; f <= n; f++) flags[f] = " " flags[f]
    }
    {
      for (f = 1; f <= n; f++) {
        rest = $0
        while ((i = index(rest, flags[f]))) {
          after = substr(rest, i + length(flags[f]), 1)
          if (after == "" || after == " ") { print; next }
          rest = substr(rest, i + length(flags[f]))
        }
      }
    }'
}

# One file per Claude session that ran connect, named by its session ID. It
# holds "claude <pid> <start time>" for the Claude that ran connect, when
# connect found it, then "root <dir>", then one "profile <dir>" line per
# scratch profile. session-end reads it to clean up after the session.
# Write or reap it only through with_session_lock.
# shellcheck disable=SC2034 # the scripts that source this file read it
sessions_dir=$plugin_dir/sessions

# Prints the value of each line in the session file that starts with the key:
# claude, root or profile.
session_field() {
  sed -n "s/^$2 //p" "$1"
}

# Takes the lock, or fails at once when another run holds it. The lock is a
# file that bash itself creates: with noclobber on, bash creates it or fails in
# one step. macOS has no flock. mkdir is not safe here: the Rust mkdir in
# Ubuntu 26.04 can succeed in two runs at once. Free the lock with rm -f.
# Versions before 2.3.1 took a directory, which also blocks this. So a message
# that says how to remove a stale lock names rm -rf.
take_lock() {
  (set -o noclobber && : >"$1") 2>/dev/null
}

# Runs the command while this process holds the session ID's lock, so two
# connect runs in one session, or a connect and a reap, do not lose each
# other's lines. A run killed outright leaves the lock, so the wait ends with
# a message instead of hanging.
with_session_lock() {
  local lock=$sessions_dir/$1.lock status=0 deadline
  shift
  mkdir -p "$sessions_dir"
  deadline=$(($(date +%s) + 10))
  until take_lock "$lock"; do
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "Another run has held $lock for 10 seconds. If no connect or session-end run is going, the lock is stale: a killed run left it behind. Remove it with: rm -rf $lock" >&2
      return 1
    fi
    sleep 0.1
  done
  "$@" || status=$?
  rm -f "$lock"
  return "$status"
}

# How long an agent-browser helper waits for a command before it exits.
# agent-browser exempts a Chrome it attaches to from its own default timeout,
# so without this a dead session's helper stays attached for good.
# shellcheck disable=SC2034 # the scripts that source this file read it
idle_timeout=15m

# Succeeds when the ID may name a session file and an agent-browser
# namespace: letters, digits, "-" and "_" only, so it holds no slash or dot.
check_session_id() {
  case $1 in
    "" | *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-]*) return 1 ;;
  esac
}

# Prints the agent-browser command to run from the given repo root: the repo's
# pinned copy through pnpm when package.json lists it in dependencies or
# devDependencies, else the global one. pnpm runs on node, so without node
# only the global one can run.
binary() {
  if [ -f "$1/package.json" ] && command -v node >/dev/null &&
    node -e "$lists_agent_browser_js" "$1/package.json" 2>/dev/null; then
    echo "pnpm exec agent-browser"
  else
    echo "agent-browser"
  fi
}

# node code that succeeds when the package.json at argv[1] lists agent-browser
# in dependencies or devDependencies.
lists_agent_browser_js='
const pkg = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const lists = ["dependencies", "devDependencies"].some((key) =>
  Object.hasOwn(pkg[key] ?? {}, "agent-browser"),
);
process.exit(lists ? 0 : 1);
'

# Prints the PID of the nearest ancestor process named claude, or fails when
# there is none, as when a person runs the script by hand. A container can
# run Claude as PID 1. ps names an npm install of Claude node, so this finds
# only the native claude binary.
claude_pid() {
  local pid=$PPID comm
  while [ "${pid:-0}" -gt 0 ]; do
    comm=$(ps -o comm= -p "$pid" 2>/dev/null) || return 1
    if [ "$(basename -- "$comm")" = claude ]; then
      echo "$pid"
      return 0
    fi
    pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ') || return 1
  done
  return 1
}

# Prints when the process started, or nothing when it has exited. The C
# locale keeps the text the same in every session that compares it.
started_at() {
  LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | sed 's/ *$//' || true
}
