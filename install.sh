#!/usr/bin/env bash
# Agent Hub for Linux: installs OR updates everything, then connects to the hub.
#
#   bash <(curl -fsSL https://raw.githubusercontent.com/critchie18/agent-hub/main/install.sh) agent-hub-rsc
#
# Options:
#   [project-id]          Firebase project (default: agent-hub-rsc)
#   --no-<name>           don't install or update that tool, e.g. --no-muse --no-grok
#                         (remembered for later runs, so updates leave it out too)
#   --with-<name>         include a tool again after an earlier --no-<name>
#   --list-skipped        show which tools you've chosen to leave out, then stop
#   --server              also set up this computer to run AI jobs as a separate AI account (AH-0266)
#   --ai-user=<name>      the AI account's name with --server (default hub-ai)
#   names: system build-tools ripgrep fd gh gcloud docker glab psql node uv cf claude codex grok
#          antigravity muse claude-plugins muse-plugin agy-plugins hub agent-setup signin github-signin
#   off by default (add with --with-<name>): docker glab psql (PostgreSQL client) muse-plugin (community Claude Code plugin for Muse)
#
# Tools: git, curl, jq, tar, unzip, Python 3 + pip, GitHub CLI, Google Cloud CLI,
#        Node.js (LTS, via nvm), uv, Cloudflare cf, Claude Code, OpenAI Codex, Grok Build,
#        Google Antigravity CLI, Meta Muse Code, the hub command, and Claude Code review
#        plugins: OpenAI's Codex plugin, xAI's Grok Build plugin, Trail of Bits' second-opinion,
#        and Google's Conductor (also installed into Antigravity).
#
# Run it again any time to update everything. One tool failing doesn't stop
# the others; a summary at the end lists what worked.

set -uo pipefail

print_help() {
  cat <<'HELP'
Agent Hub installer for Linux: installs OR updates everything, then connects to the hub.

  bash <(curl -fsSL https://raw.githubusercontent.com/critchie18/agent-hub/main/install.sh) [project-id] [options]

Options:
  [project-id]      Firebase project (default: agent-hub-rsc)
  --no-<name>       don't install or update that tool, e.g. --no-muse --no-grok
                    (remembered, so later update runs leave it out too)
  --with-<name>     include a tool again after an earlier --no-<name>
  --list-skipped    show which tools you've chosen to leave out, then stop
  --server          also set this computer up to run AI jobs in the background: a separate AI
                    account, shared folders and permissions, the job wrapper and sudo rule, and
                    the hub services (remembered; --no-server stops doing these steps)
  --ai-user=<name>  the AI account's name with --server (default hub-ai, remembered)
  --help            this help

Names: every tool in the tool list. See them, with what's on and off, using  hub tools
       (or tools.json in the Agent Hub folder). Off by default: docker, glab, psql.
Your choices are saved in ~/.agent-hub/tools.json (change them any time with  hub tools on/off).

Example: leave out Muse and Grok, using the default project:
  bash <(curl -fsSL https://raw.githubusercontent.com/critchie18/agent-hub/main/install.sh) --no-muse --no-grok
HELP
}

PROJECT_ID="agent-hub-rsc"
NO=() WITH=() LIST_ONLY=0 SERVER_ARG="" AI_USER_ARG="" want_ai_user=0 AI_ACCOUNT=0 AI_SIGNINS=0
for arg in "$@"; do
  if [ "$want_ai_user" = 1 ]; then AI_USER_ARG="$arg"; want_ai_user=0; continue; fi
  case "$arg" in
    --ai-user) want_ai_user=1 ;;
    --server) SERVER_ARG=1 ;;
    --no-server) SERVER_ARG=0 ;;
    --ai-user=*) AI_USER_ARG="${arg#--ai-user=}" ;;
    --ai-account) AI_ACCOUNT=1 ;; # internal: the --server run starts this copy as the AI account (its AIs)
    --ai-account-signins) AI_ACCOUNT=1 AI_SIGNINS=1 ;; # internal: then again, for the AI account's sign-ins
    --no-*) NO+=("${arg#--no-}") ;;
    --with-*) WITH+=("${arg#--with-}") ;;
    --skip=*) IFS=',' read -ra parts <<<"${arg#--skip=}"; NO+=("${parts[@]}") ;;
    --list-skipped) LIST_ONLY=1 ;;
    -h | --help) print_help; exit 0 ;;
    -*) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
    *) PROJECT_ID="$arg" ;;
  esac
done
[ "$want_ai_user" = 0 ] || { echo "--ai-user needs a name (--ai-user hub-ai)." >&2; exit 2; }
if [ "$AI_ACCOUNT" = 1 ] && { [ -n "$SERVER_ARG$AI_USER_ARG" ] || [ "${#NO[@]}" -gt 0 ] || [ "${#WITH[@]}" -gt 0 ] || [ "$LIST_ONLY" = 1 ]; }; then
  echo "--ai-account and --ai-account-signins are started by --server only, with no other options." >&2; exit 2
fi
REPO_URL="https://github.com/critchie18/agent-hub.git"
INSTALL_DIR="$(realpath -m "${AGENT_HUB_DIR:-$HOME/agent-hub}")" # without links, so what's checked is what runs
# --ai-account: the root-owned copy this script runs from (/opt/agent-hub), never one the AI account can change
[ "$AI_ACCOUNT" = 0 ] || INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SKIP_LOGIN="${AGENT_HUB_SKIP_LOGIN:-0}" # 1 = no Google sign-in (automated tests)
STRICT="${AGENT_HUB_STRICT:-0}"         # 1 = exit with an error if anything failed (tests)
NVM_VERSION="v0.40.3"

# ---------- output helpers ----------
if [ -t 1 ]; then B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'; else B=; G=; Y=; R=; N=; fi

section() { printf '\n%s== %s ==%s\n' "$B" "$1" "$N"; }
note() { printf '  %s\n' "$1"; }
warn() { printf '%s  ! %s%s\n' "$Y" "$1" "$N"; }
have() { command -v "$1" >/dev/null 2>&1; }
skipped() { [[ "$SKIP" == *",$1,"* ]]; }

RESULTS=()
FAILED=0
record() { RESULTS+=("$1|$2|$3"); } # name | OK/FAILED/skipped | detail

# Runs one tool's installer function; never stops the whole script.
run_tool() { # $1 = name, $2 = function, $3 = command that shows the version (optional)
  local name="$1" fn="$2" vcmd="${3:-}" out
  if skipped "$name"; then record "$name" skipped "${WHY[$name]:-left out}"; return 0; fi
  section "$name"
  if "$fn"; then
    out=""
    if [ -n "$vcmd" ]; then out="$(eval "$vcmd" 2>/dev/null | head -1 | tr -d '\r')"; fi
    printf '%s  OK %s%s\n' "$G" "$out" "$N"
    record "$name" OK "$out"
  else
    printf '%s  FAILED: %s (carrying on with the rest)%s\n' "$R" "$name" "$N"
    record "$name" FAILED "see the messages above"
    FAILED=$((FAILED + 1))
  fi
}

SUDO=""
[ "$(id -u)" -ne 0 ] && SUDO="sudo"

if have apt-get; then PM=apt
elif have dnf; then PM=dnf
else PM=none
fi
# The AI account has no sudo and installs nothing system-wide: the operator's run did that.
[ "$AI_ACCOUNT" = 0 ] || { SUDO="" PM=none; }

APT_FRESH=0
pm_update() { if [ "$PM" = apt ]; then $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -y -q && APT_FRESH=1; fi; }
pm_update_once() { [ "$APT_FRESH" = 1 ] || pm_update; } # for steps that add no new package sources
# Installs packages, or upgrades them if they're already installed.
pm_install() {
  case "$PM" in
    apt) $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -q "$@" ;;
    dnf) $SUDO dnf install -y -q "$@" && { $SUDO dnf upgrade -y -q "$@" || true; } ;;
    *) warn "Can't install '$*' automatically on this Linux; please install it yourself."; return 1 ;;
  esac
}

add_to_path_files() { # makes new terminals find commands in $1
  local line="export PATH=\"$1:\$PATH\""
  for f in "$HOME/.bashrc" "$HOME/.profile" "$HOME/.zshrc"; do
    if [ -f "$f" ] || [ "$f" = "$HOME/.bashrc" ]; then
      grep -qsF "$line" "$f" || printf '\n# Added by the Agent Hub installer\n%s\n' "$line" >>"$f"
    fi
  done
}
use_dir() { # add a folder to PATH now and for new terminals
  [ -d "$1" ] || return 0
  case ":$PATH:" in *":$1:"*) ;; *) export PATH="$1:$PATH" ;; esac
  add_to_path_files "$1"
}
# After a vendor installer, find its command even if it isn't on PATH yet.
find_cmd() { # $1 = command name
  hash -r
  have "$1" && return 0
  local d
  for d in "$HOME/.local/bin" "$HOME/bin" "$HOME/.$1/bin" "$HOME/.$1"; do
    if [ -x "$d/$1" ]; then use_dir "$d"; hash -r; return 0; fi
  done
  d="$(find "$HOME" -maxdepth 5 \( -type f -o -type l \) -name "$1" -perm -u+x -not -path '*/node_modules/*' 2>/dev/null | head -1)"
  if [ -n "$d" ]; then use_dir "$(dirname "$d")"; hash -r; return 0; fi
  warn "The installer finished, but the '$1' command can't be found."
  return 1
}
fetch_and_run() { # $1 = official installer URL (a shell script)
  local script
  script="$(curl -fsSL "$1")" || { warn "Couldn't download $1"; return 1; }
  [ -n "$script" ] || { warn "$1 was empty"; return 1; }
  bash -c "$script" </dev/null || return 1
}

# ---------- Grok Build: unified release feed ----------
GROK_UNIFIED_URL="https://x.ai/cli/unified/install.sh"
grok_version() {
  local output
  output="$("$1" --version 2>/dev/null </dev/null)" || return 1
  grep -oE '[0-9]+\.[0-9]+\.[0-9]+' <<<"$output" | head -1
}
grok_cfg_channel() {
  [ -e "$1" ] || [ -L "$1" ] || return 0
  [ -f "$1" ] && [ -r "$1" ] || return 2
  awk '
    /^[[:space:]]*\[/ { cli = ($0 ~ /^[[:space:]]*\[cli\][[:space:]]*(#.*)?$/) }
    cli && /^[[:space:]]*channel[[:space:]]*=/ {
      if (seen++ || $0 !~ /=[[:space:]]*("[[:alnum:]_-]+"|\047[[:alnum:]_-]+\047)[[:space:]]*(#.*)?$/) exit 2
      sub(/^[^=]*=[[:space:]]*["\047]/, "")
      sub(/["\047].*$/, "")
      channel = $0
    }
    END { print channel }
  ' "$1"
}
grok_cfg_has_table() { grep -qE "^[[:space:]]*\[cli\.channels\.$2\][[:space:]]*(#.*)?\$" "$1" 2>/dev/null; }
# Prints unified | legacy | fresh | bad:<reason>
grok_classify() {
  local home="$1" bin="$1/bin/grok" cfg="$1/config.toml" ch ver real host
  ch="$(grok_cfg_channel "$cfg")" || { echo "bad:invalid or unreadable config.toml channel"; return; }
  host="$home/bin/agent-host"
  if [ ! -e "$bin" ] && [ ! -L "$bin" ]; then
    if [ -n "$ch" ] || [ -e "$host" ] || [ -L "$host" ] || [ -e "$home/channel-switch.json" ] ||
        grep -qsE '^[[:space:]]*\[cli\.channels\.unified' "$cfg"; then
      echo "bad:channel or switch markers without a managed grok binary"; return
    fi
    echo fresh; return
  fi
  [ -x "$bin" ] && [ -L "$bin" ] || { echo "bad:$bin is not a managed executable link"; return; }
  real="$(readlink -f "$bin")"
  case "$real" in
    "$home"/downloads/agent-host-*)
      if [ ! -L "$host" ] || [ "$(readlink -f "$host")" != "$real" ]; then
        echo "bad:grok and agent-host do not point to the same managed download"; return
      fi
      case "$(readlink "$bin")" in agent-host|"$host") ;; *) echo "bad:grok doesn't link to agent-host"; return ;; esac
      case "$ch" in unified|unified-alpha|unified-stable) ;; *) echo "bad:unified binary but config channel is '${ch:-missing}'"; return ;; esac
      grok_cfg_has_table "$cfg" "$ch" || { echo "bad:config.toml has no [cli.channels.$ch] table"; return; }
      ver="$(grok_version "$bin")" && [ -n "$ver" ] || { echo "bad:grok --version did not report an X.Y.Z version"; return; }
      echo unified ;;
    "$home"/downloads/grok-*)
      case "$ch" in ''|stable|alpha) ;; *) echo "bad:legacy layout but channel '$ch'"; return ;; esac
      if [ -e "$host" ] || [ -L "$host" ] || [ -e "$home/channel-switch.json" ]; then echo "bad:legacy layout with unified evidence"; return; fi
      ver="$(grok_version "$bin")"
      case "${ver%%.*}" in 1) ;; *) echo "bad:legacy layout without a 1.x version"; return ;; esac
      echo legacy ;;
    *) echo "bad:unrecognised Grok executable layout" ;;
  esac
}
grok_check_path() { # returns 2 when a foreign command shadows the managed binary
  local active
  active="$(command -v grok 2>/dev/null)" || return 1
  if [ "$(type -t grok)" = file ] && [ -x "$1" ] &&
      [ "$(readlink -f "$active")" = "$(readlink -f "$1")" ]; then return 0; fi
  warn "Another 'grok' command ($active) shadows $1. Remove or reorder it."
  return 2
}
grok_signin_note() { # $1 = managed binary; never logs in or out
  if [ "$SKIP_LOGIN" = 1 ]; then note "Grok sign-in was not checked (AGENT_HUB_SKIP_LOGIN=1)."; return 0; fi
  local out rc=0
  if have timeout; then out="$(timeout 20 "$1" models 2>&1 </dev/null)" || rc=$?; else rc=1; fi
  if grep -qiE 'not (authenticated|signed in|logged in)|please (log|sign) ?in|run .?grok login' <<<"$out"; then
    note "Grok is installed but signed out. Sign in yourself the first time: run  grok  (or  grok login)."
  elif [ "$rc" -ne 0 ] || [ -z "$out" ]; then
    note "Grok sign-in could not be checked (the status check did not finish cleanly)."
  fi
  return 0
}
v_grok() { "${GROK_HOME:-$HOME/.grok}/bin/grok" --version </dev/null; }
install_grok() { # uses TOOL_JSON
  local url home bin kind before="" after cur_ch="" path_status=0
  url="$(jq -r '.linux.script // empty' <<<"$TOOL_JSON")"
  if [ "$url" != "$GROK_UNIFIED_URL" ]; then
    warn "The tool list gives '$url' for Grok; this installer only runs $GROK_UNIFIED_URL. Update Agent Hub."
    return 1
  fi
  home="$(readlink -m "${GROK_HOME:-$HOME/.grok}")"; bin="$home/bin/grok"
  grok_check_path "$bin" || path_status=$?
  [ "$path_status" -ne 2 ] || return 1
  kind="$(grok_classify "$home")"
  case "$kind" in
    bad:*) warn "Not touching Grok: ${kind#bad:}."; return 1 ;;
    fresh)
      note "Installing Grok Build from the unified (2.x) channel." ;;
    legacy) note "Moving Grok Build from the old 1.x build to the unified (2.x) channel." ;;
    unified)
      note "Grok Build is on the unified channel; updating in place."
      before="$(grok_version "$bin")" && [ -n "$before" ] || return 1
      cur_ch="$(grok_cfg_channel "$home/config.toml")" || return 1 ;;
  esac
  if [ "$kind" = unified ]; then
    "$bin" update </dev/null || { warn "grok update failed."; return 1; }
  else
    fetch_and_run "$GROK_UNIFIED_URL" || return 1
  fi
  hash -r
  kind="$(grok_classify "$home")"
  if [ "$kind" != unified ]; then warn "After the install, Grok is not a verified unified install (${kind#bad:})."; return 1; fi
  after="$(grok_version "$bin")" && [ -n "$after" ] || return 1
  if [ -n "$before" ]; then
    [ "$(grok_cfg_channel "$home/config.toml")" = "$cur_ch" ] || { warn "Grok's channel changed during the update."; return 1; }
    if [ "$(printf '%s\n%s\n' "$before" "$after" | sort -V | head -1)" != "$before" ]; then warn "Grok went from $before to $after (older). Not accepting that."; return 1; fi
  fi
  path_status=0
  grok_check_path "$bin" || path_status=$?
  [ "$path_status" -ne 2 ] || return 1
  if [ "$path_status" = 1 ]; then use_dir "$home/bin"; fi
  if ! grok_check_path "$bin"; then warn "Grok is in $home/bin. Open a new terminal to refresh PATH."; return 1; fi
  grok_signin_note "$bin"
  return 0
}

load_nvm() {
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$NVM_DIR/nvm.sh" ]; then
    set +u # nvm doesn't support strict mode
    # shellcheck disable=SC1091
    . "$NVM_DIR/nvm.sh"
    set -u
  fi
}
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
# Node 22.18 or newer (Cloudflare's cf needs it): prints yes/no
node_new_enough() { node -e 'const [a,b]=process.versions.node.split(".").map(Number); console.log(a>22||(a===22&&b>=18)?"yes":"no")' 2>/dev/null || echo no; }
npm_global_prefix() {
  local p
  p="$(npm prefix -g 2>/dev/null || true)"
  if [ -z "$p" ] || [ ! -d "$p" ]; then p="$(node -p "require('path').resolve(process.execPath, '..', '..')")"; fi
  printf '%s' "$p"
}
ensure_npm_global_writable() {
  local prefix
  prefix="$(npm_global_prefix)"
  if [ ! -w "$prefix" ] || { [ -d "$prefix/lib/node_modules" ] && [ ! -w "$prefix/lib/node_modules" ]; }; then
    note "Setting npm to install commands in your own folder (~/.local), so no sudo is needed."
    npm config set prefix "$HOME/.local" || return 1
    mkdir -p "$HOME/.local/bin"
    use_dir "$HOME/.local/bin"
  fi
}
npm_bin_on_path() { use_dir "$(npm_global_prefix)/bin"; hash -r; }
npm_global() { # install/update global npm packages
  have npm || { warn "Needs Node.js first."; return 1; }
  ensure_npm_global_writable || return 1
  npm install -g --no-audit --no-fund --no-update-notifier --loglevel=error "$@" || return 1
  npm_bin_on_path
}

# ======================= the tools =======================

t_system() { # git, curl, jq, tar, unzip, python3 + pip
  local pkgs
  case "$PM" in
    apt) pkgs=(git curl jq tar unzip ca-certificates gnupg python3 python3-pip python3-venv libatomic1) ;;
    dnf) pkgs=(git curl jq tar unzip ca-certificates gnupg2 python3 python3-pip libatomic) ;;
    *)
      local c missing=()
      for c in git curl jq tar python3; do have "$c" || missing+=("$c"); done
      [ "${#missing[@]}" -eq 0 ] || { warn "Please install: ${missing[*]}"; return 1; }
      return 0
      ;;
  esac
  pm_update && pm_install "${pkgs[@]}"
}



t_fd() { # fast file finder; Debian/Ubuntu call it fdfind, so add the usual "fd" name
  case "$PM" in
    apt)
      pm_update_once && pm_install fd-find || return 1
      if ! have fd && have fdfind; then
        mkdir -p "$HOME/.local/bin" && ln -sf "$(command -v fdfind)" "$HOME/.local/bin/fd" && use_dir "$HOME/.local/bin"
        hash -r
      fi
      ;;
    dnf) pm_install fd-find ;;
    *) have fd || { warn "Please install fd (https://github.com/sharkdp/fd)."; return 1; } ;;
  esac
  have fd
}

t_docker() { # only with --with-docker
  if have docker; then
    if { [ "$PM" = apt ] && dpkg -s docker-ce >/dev/null 2>&1; } || { [ "$PM" = dnf ] && rpm -q docker-ce >/dev/null 2>&1; }; then
      note "Updating Docker from Docker's own package source."
      pm_update && pm_install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin || return 1
    else
      note "Docker is already installed (not from Docker's package source); your system's updates keep it current."
    fi
  else
    note "Installing Docker with Docker's official installer (get.docker.com)."
    have curl || { pm_update_once && pm_install curl ca-certificates; } || return 1
    local script
    script="$(curl -fsSL https://get.docker.com)" || { warn "Couldn't download Docker's installer."; return 1; }
    printf '%s' "$script" | $SUDO sh || return 1
    if have systemctl; then $SUDO systemctl enable --now docker >/dev/null 2>&1 || true; fi
  fi
  if [ -n "$SUDO" ] && ! id -nG "$USER" 2>/dev/null | grep -qw docker; then
    $SUDO usermod -aG docker "$USER" && note "Added you to the 'docker' group: log out and back in to use docker without sudo."
  fi
  hash -r
  have docker
}

t_glab() { # GitLab CLI (only with --with-glab): latest official package from GitLab's releases
  local arch ext api url tmp
  case "$(uname -m)" in x86_64 | amd64) arch=amd64 ;; aarch64 | arm64) arch=arm64 ;; *) warn "No glab package for $(uname -m)."; return 1 ;; esac
  case "$PM" in apt) ext=deb ;; dnf) ext=rpm ;; *) warn "Install glab from https://gitlab.com/gitlab-org/cli"; return 1 ;; esac
  have curl && have jq || { pm_update_once && pm_install curl jq ca-certificates; } || return 1
  api="https://gitlab.com/api/v4/projects/gitlab-org%2Fcli/releases/permalink/latest"
  local release latest
  release="$(curl -fsSL --retry 4 --retry-delay 3 --retry-all-errors "$api")" || { warn "Couldn't reach GitLab to find the latest glab."; return 1; }
  latest="$(printf '%s' "$release" | jq -r '.tag_name // empty' | sed 's/^v//')"
  url="$(printf '%s' "$release" | jq -r --arg re "linux_${arch}\\.${ext}$" '[.assets.links[] | select(.name | test($re; "i")) | .url][0] // empty')"
  [ -n "$url" ] || { warn "Couldn't find the latest glab package for linux_${arch}.${ext}."; return 1; }
  if [ -n "$latest" ] && have glab && glab --version 2>/dev/null | grep -qF " $latest"; then
    note "glab is already the latest version ($latest)."
    return 0
  fi
  tmp="$(mktemp -d)" && curl -fsSL --retry 4 --retry-delay 3 --retry-all-errors -o "$tmp/glab.$ext" "$url" || return 1
  case "$ext" in
    deb) $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -q "$tmp/glab.deb" ;;
    rpm) $SUDO dnf install -y -q "$tmp/glab.rpm" ;;
  esac
  local rc=$?
  rm -rf "$tmp"
  hash -r
  [ $rc -eq 0 ] && have glab
}


t_gh() {
  case "$PM" in
    apt)
      if [ ! -f /etc/apt/sources.list.d/github-cli.list ]; then
        $SUDO mkdir -p -m 755 /etc/apt/keyrings &&
          curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | $SUDO tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null &&
          $SUDO chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg &&
          echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" |
          $SUDO tee /etc/apt/sources.list.d/github-cli.list >/dev/null || return 1
      fi
      pm_update && pm_install gh
      ;;
    dnf)
      if [ ! -f /etc/yum.repos.d/gh-cli.repo ]; then
        curl -fsSL https://cli.github.com/packages/rpm/gh-cli.repo | $SUDO tee /etc/yum.repos.d/gh-cli.repo >/dev/null || return 1
      fi
      pm_install gh
      ;;
    *) have gh || { warn "Install GitHub CLI from https://cli.github.com"; return 1; } ;;
  esac
}

t_gcloud() {
  case "$PM" in
    apt)
      if [ ! -f /etc/apt/sources.list.d/google-cloud-sdk.list ]; then
        curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg | $SUDO gpg --dearmor --yes -o /usr/share/keyrings/cloud.google.gpg &&
          echo "deb [signed-by=/usr/share/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main" |
          $SUDO tee /etc/apt/sources.list.d/google-cloud-sdk.list >/dev/null || return 1
      fi
      pm_update && pm_install google-cloud-cli || return 1
      ;;
    dnf)
      if [ ! -f /etc/yum.repos.d/google-cloud-sdk.repo ]; then
        $SUDO tee /etc/yum.repos.d/google-cloud-sdk.repo >/dev/null <<EOF || return 1
[google-cloud-cli]
name=Google Cloud CLI
baseurl=https://packages.cloud.google.com/yum/repos/cloud-sdk-el9-$(uname -m)
enabled=1
gpgcheck=1
repo_gpgcheck=0
gpgkey=https://packages.cloud.google.com/yum/doc/rpm-package-key.gpg
EOF
      fi
      pm_install libxcrypt-compat 2>/dev/null || true
      pm_install google-cloud-cli || return 1
      ;;
    *) have gcloud || { warn "Install the Google Cloud CLI: https://cloud.google.com/sdk/docs/install"; return 1; } ;;
  esac
  hash -r
  have gcloud
}

t_node() { # Node.js LTS via nvm (just for you, no sudo). A system Node 20+ is kept if nvm isn't used.
  load_nvm
  if [ ! -s "$NVM_DIR/nvm.sh" ] && [ "$(node_new_enough)" = yes ]; then
    note "Using your system's Node.js $(node --version); your system's updates keep it current."
    return 0
  fi
  if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    touch "$HOME/.bashrc"
    curl -fsSL "https://raw.githubusercontent.com/nvm-sh/nvm/$NVM_VERSION/install.sh" | bash || return 1
    load_nvm
  fi
  local rc
  set +u
  nvm install --lts --no-progress && nvm alias default 'lts/*' >/dev/null
  rc=$?
  set -u
  hash -r
  if [ $rc -ne 0 ] || [ "$(node_new_enough)" != yes ]; then
    warn "Node.js isn't usable: $(node --version 2>&1 | head -2)"
    return 1
  fi
  remove_old_nvm_nodes
}

# nvm keeps every Node.js version it installed, each with its own copies of the npm tools (Codex, cf,
# hub). After an update, the older versions this installer set up (the ones that hold the hub
# package) are removed, with the PATH lines it added for them, so no outdated copy of an AI tool
# stays behind or on PATH. One that still has programs running from it is left, and this step fails
# until it's gone (run again once they've stopped).
remove_old_nvm_nodes() {
  local keep d pids left=0 f
  set +u
  keep="$(nvm version default 2>/dev/null)"
  set -u
  case "$keep" in v[0-9]*) ;; *) return 0 ;; esac
  for f in "$HOME/.bashrc" "$HOME/.profile" "$HOME/.zshrc"; do
    forget_nvm_path_lines "$f" "$NVM_DIR" "$NVM_DIR/versions/node/$keep" || warn "Couldn't remove old Node.js PATH lines from $f."
  done
  drop_old_nvm_from_path "$NVM_DIR/versions/node/$keep/bin"
  while IFS= read -r d; do
    pids="$(pids_using "$d" | tr '\n' ' ')"
    if [ -n "$pids" ]; then
      warn "The older Node.js ${d##*/} holds outdated copies of the AI tools, but programs are still running from it (process ${pids% }). Stop them (a background hub: hub daemon stop), then run this again to remove it."
      left=1; continue
    fi
    note "Removing the older Node.js ${d##*/} and the outdated tools in it ($(node_globals "$d"))."
    set +u
    nvm uninstall "${d##*/}" >/dev/null 2>&1
    set -u
    [ ! -e "$d" ] || { warn "Couldn't remove $d."; left=1; }
  done < <(old_nvm_nodes "$NVM_DIR" "$keep")
  [ "$left" = 0 ]
}
node_globals() { # $1 = a Node folder: the npm packages installed in it, apart from npm itself
  local m sub out=""
  for m in "$1"/lib/node_modules/*; do
    [ -e "$m" ] || continue
    case "${m##*/}" in
      npm) ;;
      @*) for sub in "$m"/*; do [ -e "$sub" ] && out="${out:+$out, }${m##*/}/${sub##*/}"; done ;;
      *) out="${out:+$out, }${m##*/}" ;;
    esac
  done
  printf '%s' "${out:-no other tools}"
}
old_nvm_nodes() { # $1 = NVM_DIR, $2 = the version to keep (vX.Y.Z): other versions that hold the hub package
  local d
  for d in "$1"/versions/node/v*; do
    [ -d "$d" ] && [ "${d##*/}" != "$2" ] && [ -e "$d/lib/node_modules/agent-hub" ] && printf '%s\n' "$d"
  done
  return 0
}
pids_using() { # $1 = folder: the processes running a program from it (by their program or command line)
  local p exe args
  for p in /proc/[0-9]*; do
    exe="$(readlink "$p/exe" 2>/dev/null)" || exe=""
    args="$(tr '\0' ' ' 2>/dev/null <"$p/cmdline")" || args=""
    case "$exe $args" in *"$1/"*) printf '%s\n' "${p#/proc/}" ;; esac
  done
  return 0
}
# Drops the PATH lines this installer added (add_to_path_files) for nvm Node folders other than $3.
# Lines the person wrote themselves are left alone. The file keeps its owner and permissions.
forget_nvm_path_lines() { # $1 = file, $2 = NVM_DIR, $3 = the Node folder to keep
  local tmp
  [ -f "$1" ] || return 0
  tmp="$(mktemp)" || return 1
  PRE="export PATH=\"$2/versions/node/" KEEP="export PATH=\"$3/bin:\$PATH\"" awk '
    { line[NR] = $0 }
    END {
      pre = ENVIRON["PRE"]; keep = ENVIRON["KEEP"]; out = 0
      for (i = 1; i <= NR; i++) {
        if (line[i] == "# Added by the Agent Hub installer" && i < NR && index(line[i + 1], pre) == 1 &&
            substr(line[i + 1], length(pre) + 1) ~ /^v[0-9][0-9.]*\/bin:\$PATH"$/ && line[i + 1] != keep) {
          if (out > 0 && buf[out] == "") out-- # the blank line the installer wrote before it
          i++
          continue
        }
        buf[++out] = line[i]
      }
      for (i = 1; i <= out; i++) print buf[i]
    }' "$1" >"$tmp" || { rm -f "$tmp"; return 1; }
  cmp -s "$1" "$tmp" || cat "$tmp" >"$1" || { rm -f "$tmp"; return 1; }
  rm -f "$tmp"
}
drop_old_nvm_from_path() { # $1 = the nvm Node bin folder to keep; this run's PATH loses the others
  local IFS=: d out=""
  for d in $PATH; do
    case "$d" in "$NVM_DIR"/versions/node/*) [ "$d" = "$1" ] || continue ;; esac
    out="${out:+$out:}$d"
  done
  export PATH="$out"
  hash -r
}

t_uv() {
  if have uv; then
    uv self update 2>/dev/null || note "uv was installed another way; its own updater handles it."
  else
    curl -LsSf https://astral.sh/uv/install.sh | sh || return 1
  fi
  find_cmd uv
}

t_cf() { # Cloudflare's cf CLI (also installed as "cloudflare", in case another tool is called cf)
  if [ "$(node_new_enough)" != yes ]; then warn "Cloudflare's cf needs Node.js 22.18 or newer."; return 1; fi
  npm_global cf@latest && find_cmd cloudflare
}

t_codex() {
  npm_global @openai/codex@latest && find_cmd codex || return 1
  local copies
  copies="$(type -ap codex | awk '!seen[$0]++')"
  if [ "$(printf '%s\n' "$copies" | grep -c .)" -gt 1 ]; then
    # An extra copy can be outdated (missing security fixes) and run in place of this one.
    warn "There is more than one copy of Codex, so this step fails until only one is left:"
    local c
    while IFS= read -r c; do note "  $c  ($("$c" --version </dev/null 2>/dev/null | head -1))"; done <<<"$copies"
    note "This installer's copy is in $(npm_global_prefix)/bin. Remove the others (with whatever installed them), then run this again."
    return 1
  fi
}

# Claude Code review plugins (trusted publishers only): source | marketplace | plugin id
CC_PLUGINS=(
  "openai/codex-plugin-cc|openai-codex|codex@openai-codex"         # OpenAI (official): /codex:review
  "xai-org/grok-build-plugin-cc|xai-grok-build|grok-build@xai-grok-build" # xAI (official): /grok-build:review
  "trailofbits/skills|trailofbits|second-opinion@trailofbits"      # Trail of Bits: reviews by Codex or Antigravity
  "gemini-cli-extensions/conductor|conductor|conductor@conductor"  # Google: Conductor spec -> plan -> implement -> review
)
# If Claude Code settings (yours or your organization's) already declare a plugin catalog by
# this name, print the source they declare, so it can be added from there.
declared_marketplace_source() { # $1 = catalog name
  local f src
  for f in "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" /etc/claude-code/managed-settings.json; do
    [ -f "$f" ] || continue
    src="$(jq -r --arg n "$1" '.extraKnownMarketplaces[$n].source // empty
      | if .source == "github" then .repo
        elif .source == "git" or .source == "url" then .url
        elif .source == "directory" or .source == "file" then .path
        else empty end' "$f" 2>/dev/null)"
    if [ -n "$src" ]; then printf '%s' "$src"; return 0; fi
  done
  return 1
}
# Community plugins: optional, off unless you turn them on (hub tools on muse-plugin).
MUSE_PLUGIN=("rtravellin/muse-code-plugin-cc|meta-muse-code|muse@meta-muse-code") # community (not Meta): /muse:review
install_cc_plugins() { # entries: source|marketplace|plugin id
  have claude || { warn "Needs Claude Code first."; return 1; }
  local entry src mkt id rc=0
  for entry in "$@"; do
    IFS='|' read -r src mkt id <<<"$entry"
    note "Plugin $id"
    if ! claude plugin marketplace add "$src" </dev/null >/dev/null; then
      # Your settings (or your organization's) may already declare this catalog from another source.
      local declared
      if declared="$(declared_marketplace_source "$mkt")"; then
        note "Your Claude Code settings already list the '$mkt' catalog at $declared; adding it from there."
        claude plugin marketplace add "$declared" </dev/null >/dev/null || warn "Couldn't add it from $declared either."
      else
        note "Your Claude Code settings may already define '$mkt'; trying to use that."
      fi
    fi
    claude plugin marketplace update "$mkt" </dev/null >/dev/null || true
    if ! claude plugin install "$id" </dev/null; then
      warn "Couldn't install $id. To see where your settings point the '$mkt' catalog, run:  claude plugin marketplace list"
      rc=1; continue
    fi
    claude plugin update "$id" </dev/null || true
  done
  return $rc
}
t_claude_plugins() { install_cc_plugins "${CC_PLUGINS[@]}"; }
t_muse_plugin() { install_cc_plugins "${MUSE_PLUGIN[@]}"; }
v_muse_plugin() {
  claude plugin list --json 2>/dev/null | jq -r '[.[] | select(.id=="muse@meta-muse-code") | "muse \(.version)"] | join(", ")'
}
v_claude_plugins() {
  claude plugin list --json 2>/dev/null | jq -r '[.[] | select(.id=="codex@openai-codex" or .id=="grok-build@xai-grok-build" or .id=="second-opinion@trailofbits" or .id=="conductor@conductor") | "\(.id | split("@")[0]) \(.version)"] | join(", ")'
}

# Antigravity CLI plugins: name | source
AGY_PLUGINS=(
  "conductor|https://github.com/gemini-cli-extensions/conductor" # Google: Conductor
)
t_agy_plugins() {
  have agy || { warn "Needs the Antigravity CLI first."; return 1; }
  local entry name url rc=0
  for entry in "${AGY_PLUGINS[@]}"; do
    IFS='|' read -r name url <<<"$entry"
    note "Antigravity plugin $name"
    if agy plugins list </dev/null 2>/dev/null | grep -qiw "$name"; then
      # Antigravity has no plugin update command: update = reinstall from the latest source.
      agy plugins uninstall "$name" </dev/null >/dev/null 2>&1 || true
    fi
    agy plugins install "$url" </dev/null || rc=1
  done
  return $rc
}
v_agy_plugins() { agy plugins list </dev/null 2>/dev/null | grep -i conductor | head -1 | tr -s ' '; }

# Changes in the hub folder would block the update. Differences that are only line endings are
# discarded; real changes are saved in git's stash, not lost.
clear_hub_folder_changes() {
  [ -n "$(git -C "$INSTALL_DIR" status --porcelain --untracked-files=no 2>/dev/null)" ] || return 0
  if git -C "$INSTALL_DIR" diff --ignore-cr-at-eol --quiet; then
    git -C "$INSTALL_DIR" checkout -- .
  else
    git -C "$INSTALL_DIR" stash push -q -m "Changes saved by the Agent Hub installer, $(date '+%Y-%m-%d %H:%M')" &&
      note "Your hub folder had changes of its own; they're saved, not lost (see: git -C \"$INSTALL_DIR\" stash list)."
  fi
}

t_hub() {
  have npm || { warn "Needs Node.js first."; return 1; }
  if [ -d "$INSTALL_DIR/.git" ]; then
    clear_hub_folder_changes
    git -C "$INSTALL_DIR" pull --ff-only -q 2>/dev/null || note "(Couldn't check for Agent Hub updates; using the copy you have.)"
    clear_hub_folder_changes
  else
    git clone -q "$REPO_URL" "$INSTALL_DIR" || return 1
  fi
  (cd "$INSTALL_DIR" && npm install --no-audit --no-fund --no-update-notifier --loglevel=error) || return 1
  ensure_npm_global_writable || return 1
  (cd "$INSTALL_DIR" && npm install -g . --no-audit --no-fund --no-update-notifier --loglevel=error) || return 1
  # npm rewrites hub.js's line endings when it installs it; don't let that look like a change.
  [ -d "$INSTALL_DIR/.git" ] && clear_hub_folder_changes
  npm_bin_on_path
  have hub
}

t_agent_setup() {
  have hub || { warn "Needs the hub command."; return 1; }
  # from /, so the folder you ran this in isn't recorded as a project. On a server, Codex jobs get
  # internet access in their sandbox (they push branches and open pull requests).
  if [ "$SERVER" = 1 ] || [ "$AI_ACCOUNT" = 1 ]; then
    (cd / && HUB_CODEX_NETWORK=1 hub setup-agents)
  else
    (cd / && hub setup-agents)
  fi
}

t_github_signin() { # sign in to GitHub once so the AIs can push your work; set git's name/email if missing
  have gh || { warn "Needs the GitHub CLI."; return 1; }
  if gh auth status >/dev/null 2>&1; then
    note "Already signed in to GitHub."
  else
    note "Sign in to GitHub, so the AIs can save (push) your work. A code and a link will appear."
    echo "(GitHub sign-in prompt shown on screen; not copied to the log)"
    gh auth login --hostname github.com --git-protocol https --web >&3 2>&4 || return 1
  fi
  gh auth setup-git || return 1
  git_identity
}
git_identity() { # git's name and email from the GitHub sign-in, if they aren't set yet
  if [ -z "$(git config --global user.name)" ] || [ -z "$(git config --global user.email)" ]; then
    local login name id
    login="$(gh api user --jq .login 2>/dev/null)" || login=""
    name="$(gh api user --jq '.name // empty' 2>/dev/null)" || name=""
    id="$(gh api user --jq .id 2>/dev/null)" || id=""
    if [ -n "$login" ]; then
      [ -n "$(git config --global user.name)" ] || git config --global user.name "${name:-$login}"
      # GitHub's private no-reply address, so your real email isn't published in commits
      [ -n "$(git config --global user.email)" ] || git config --global user.email "${id}+${login}@users.noreply.github.com"
      note "Git will record your work as $(git config --global user.name) <$(git config --global user.email)>."
    fi
  fi
}

v_github_signin() { gh api user --jq .login 2>/dev/null; }

# ---------- the AI account's sign-ins (--ai-account-signins, run by --server) ----------
# Each AI is signed in by you, as the AI account, with your own subscription: a fresh sign-in of its
# own, never a copy of yours. The check is hub's own (hub signin), the one it makes before starting a
# job. Links, codes and the token you type go to the terminal only, never to the log.
ai_signin_kind() { # $1 = agent; prints subscription, signed-out, api-key, unknown, skipped or not-installed
  (cd / && HUB_NO_DISPATCH=1 HUB_GITHUB=off hub signin "$1" --json 2>/dev/null) | jq -r '.[0].kind // "unknown"' 2>/dev/null || echo unknown
}
ask_on_screen() { # $1 = question; 0 = go ahead, 1 = skip (also on Ctrl+C)
  local ans=""
  printf '%s  %s [Enter = yes, s = skip] %s' "$B" "$1" "$N" >&3
  read -r ans </dev/tty || ans=s
  case "$ans" in s | S | skip | n | N | no) return 1 ;; *) return 0 ;; esac
}
# Sign-ins are never offered (or checked) in CI or the cloud, nor with AGENT_HUB_SKIP_LOGIN=1.
signin_not_here() { # $1 = step name; 0 = skipped here
  if [ -n "${AGENT_HUB_CI_OR_CLOUD:-}" ]; then
    note "Skipped: subscription sign-ins aren't allowed in CI or the cloud ($AGENT_HUB_CI_OR_CLOUD)."
    record "$1" skipped "CI or the cloud ($AGENT_HUB_CI_OR_CLOUD)"; return 0
  fi
  if [ "$SKIP_LOGIN" = 1 ]; then note "Skipped: sign-ins are off (AGENT_HUB_SKIP_LOGIN=1)."; record "$1" skipped "AGENT_HUB_SKIP_LOGIN=1"; return 0; fi
  return 1
}
ai_signin() { # $1 = agent, $2 = name, $3... = the sign-in command
  local agent="$1" name="$2" kind
  shift 2
  section "sign in: $name"
  signin_not_here "signin-$agent" && return
  kind="$(ai_signin_kind "$agent")"
  case "$kind" in
    subscription) printf '%s  OK signed in (subscription)%s\n' "$G" "$N"; record "signin-$agent" OK "signed in as $(id -un)"; return ;;
    not-installed) note "Skipped: $name isn't installed for $(id -un)."; record "signin-$agent" skipped "$name isn't installed for $(id -un)"; return ;;
    skipped) note "Skipped: not checked here (CI or the cloud)."; record "signin-$agent" skipped "not checked here (CI or the cloud)"; return ;;
    api-key) warn "$name is signed in with an API key. Hub jobs use your subscription only, so sign in again with your subscription." ;;
  esac
  if [ "$HAVE_TTY" != 1 ]; then
    warn "Not signed in, and there's no terminal here to sign in from. Run the installer from a terminal."
    record "signin-$agent" FAILED "not signed in (needs a terminal)"; FAILED=$((FAILED + 1)); return
  fi
  note "Not signed in as $(id -un). Sign in with YOUR OWN $name subscription (the same account you use yourself)."
  case "$agent" in
    codex) note "Codex: first turn on 'Device code login' in ChatGPT (Settings > Security), or the code will be refused." ;;
    antigravity) note "Antigravity opens: sign in when it asks, then leave it by typing /quit." ;;
  esac
  note "(Ctrl+C skips this sign-in; the installer carries on.)"
  if ! ask_on_screen "Sign in to $name as $(id -un) now?"; then
    record "signin-$agent" skipped "you chose to skip it (run the installer again to sign in)"; return
  fi
  echo "($name sign-in shown on screen only; not copied to the log)"
  (cd "$HOME" && "$@") </dev/tty >&3 2>&4 || true
  kind="$(ai_signin_kind "$agent")"
  if [ "$kind" = subscription ]; then
    printf '%s  OK signed in (subscription)%s\n' "$G" "$N"; record "signin-$agent" OK "signed in as $(id -un)"
  else
    printf '%s  FAILED: %s still shows %s (carrying on with the rest)%s\n' "$R" "$name" "$kind" "$N"
    record "signin-$agent" FAILED "still $kind; run the installer again to retry"; FAILED=$((FAILED + 1))
  fi
}
# GitHub for the AI account: one fine-grained token limited to the hub's repositories, never a full
# GitHub sign-in (which could also change GitHub Actions workflows and every other repository).
# Prints one line: none | ok <login> | bad <why>. Fails closed: anything it can't confirm is bad.
# Reads no token: gh auth status shows only the token's kind (its first characters, the rest masked).
gh_accounts() { # the github.com accounts gh auth status lists, working or not
  sed -n -E 's/.*(Logged in to|Failed to log in to) github\.com account ([^ ]+).*/\2/p'
}
gh_token_state() {
  local status accounts n login
  status="$(gh auth status --hostname github.com 2>&1)" || true
  accounts="$(gh_accounts <<<"$status")"
  n="$(grep -c . <<<"$accounts")"
  if [ "$n" -eq 0 ]; then
    if grep -qiE 'not logged in|no accounts|You are not logged' <<<"$status"; then echo none; else echo "bad gh auth status gave no account it could confirm"; fi
    return
  fi
  [ "$n" -eq 1 ] || { echo "bad more than one GitHub account is signed in ($(tr '\n' ' ' <<<"$accounts"))"; return; }
  if grep -q 'Failed to log in' <<<"$status"; then echo "bad GitHub didn't accept the token (it may have expired)"; return; fi
  grep -qE '^[[:space:]]*- Token: github_pat_' <<<"$status" || { echo "bad not a fine-grained token (they start with github_pat_)"; return; }
  local headers
  headers="$(gh api -i user 2>/dev/null | tr -d '\r')" || { echo "bad GitHub didn't accept the token (it may have expired)"; return; }
  grep -qE '^HTTP/[0-9.]+ 200' <<<"$headers" || { echo "bad GitHub didn't accept the token (it may have expired)"; return; }
  if grep -qiE '^x-oauth-scopes: *[^ ]' <<<"$headers"; then echo "bad the token has OAuth scopes, so it isn't a fine-grained token"; return; fi
  login="$(gh api user --jq .login 2>/dev/null)" && [ -n "$login" ] || { echo "bad couldn't read the token's GitHub login"; return; }
  echo "ok $login"
}
gh_logout_all() { # every github.com account in this account's gh, so only the new token remains
  local a
  for a in $(gh auth status --hostname github.com 2>&1 | gh_accounts); do
    gh auth logout --hostname github.com --user "$a" >/dev/null 2>&1 || true
  done
}
ai_github_signin() {
  section "sign in: GitHub (for pushing branches and opening pull requests)"
  signin_not_here signin-github && return
  have gh || { record signin-github FAILED "the GitHub CLI (gh) isn't installed"; FAILED=$((FAILED + 1)); return; }
  local state
  state="$(gh_token_state)"
  case "$state" in
    ok\ *)
      gh auth setup-git >/dev/null 2>&1 || true
      git_identity
      printf '%s  OK %s%s\n' "$G" "${state#ok }" "$N"
      record signin-github OK "fine-grained token for ${state#ok }"; return ;;
    bad\ *) warn "$(id -un)'s GitHub sign-in can't be used for AI jobs: ${state#bad }. Add a fine-grained token to replace it." ;;
  esac
  if [ "$HAVE_TTY" != 1 ]; then record signin-github FAILED "needs a terminal"; FAILED=$((FAILED + 1)); return; fi
  note "The AI account needs its own GitHub token, limited to the hub's repositories. Make one now:"
  note "  1. Open https://github.com/settings/personal-access-tokens/new (Fine-grained token)."
  note "  2. Name it (for example 'Agent Hub AI jobs on $(hostname)'), and pick an expiry date."
  note "  3. Resource owner: whoever owns the hub's repositories. Repository access: Only select repositories,"
  note "     and choose the repositories the AIs work on."
  note "  4. Repository permissions: Contents = Read and write, Pull requests = Read and write."
  note "     Nothing else (Metadata = Read-only is added for you). Never Workflows or Administration."
  note "  5. Generate it and copy it. Paste it below: it isn't shown, and it's never saved in the log."
  note "(Ctrl+C skips this step; the installer carries on.)"
  if ! ask_on_screen "Add the token for $(id -un) now?"; then
    record signin-github skipped "you chose to skip it (run the installer again to add it)"; return
  fi
  local token=""
  printf '  Token (hidden): ' >&3
  IFS= read -rs token </dev/tty || token=""
  printf '\n' >&3
  case "$token" in
    github_pat_*) ;;
    *) token=""; warn "That isn't a fine-grained token (they start with github_pat_). Nothing was changed."
      record signin-github FAILED "not a fine-grained token"; FAILED=$((FAILED + 1)); return ;;
  esac
  [ "$state" = none ] || { note "Signing out the GitHub sign-in $(id -un) had, so only the new token remains."; gh_logout_all; }
  if ! printf '%s\n' "$token" | gh auth login --hostname github.com --git-protocol https --with-token >/dev/null 2>&1; then
    token=""; warn "GitHub didn't accept that token."
    record signin-github FAILED "GitHub refused the token"; FAILED=$((FAILED + 1)); return
  fi
  token=""
  state="$(gh_token_state)"
  case "$state" in
    ok\ *) ;;
    *) warn "The token was saved, but it can't be used for AI jobs: ${state#bad }. Signing it out again."
      gh_logout_all
      record signin-github FAILED "${state#bad }"; FAILED=$((FAILED + 1)); return ;;
  esac
  gh auth setup-git >/dev/null 2>&1 || true
  git_identity
  printf '%s  OK %s%s\n' "$G" "${state#ok }" "$N"
  record signin-github OK "fine-grained token for ${state#ok }"
}
ai_account_signins() {
  trap ':' INT # Ctrl+C ends only the sign-in that's running (or skips a question); see ai_signin
  ai_signin claude "Claude Code" claude auth login --claudeai
  ai_signin codex "OpenAI Codex" codex login --device-auth
  ai_signin grok "Grok Build" grok login --device-auth
  ai_signin antigravity "Google Antigravity" agy
  ai_signin muse "Meta Muse Code" muse login
  ai_github_signin
  trap - INT
}

t_signin() {
  have gcloud || { warn "Needs the Google Cloud CLI."; return 1; }
  have hub || { warn "Needs the hub command."; return 1; }
  local adc="${GOOGLE_APPLICATION_CREDENTIALS:-${CLOUDSDK_CONFIG:-$HOME/.config/gcloud}/application_default_credentials.json}"
  if [ -s "$adc" ]; then
    note "Already signed in to Google."
  else
    note "Sign in with the SAME Google account that owns the Firebase project, then click Allow."
    local flags=()
    if [ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
      flags=(--no-browser)
      note "No screen here: gcloud prints a command to run on a computer that has a browser and gcloud"
      note "(for example your Windows PC); then paste back what that prints."
    fi
    echo "(Google sign-in prompt shown on screen; not copied to the log)"
    gcloud auth application-default login ${flags[@]+"${flags[@]}"} >&3 2>&4 || return 1
  fi
  if ! grep -qs "\"quota_project_id\": *\"$PROJECT_ID\"" "$adc"; then
    gcloud auth application-default set-quota-project "$PROJECT_ID" || return 1
  fi
  (cd / && hub init "$PROJECT_ID")
}

# Installs a tool from its tool-list entry (apt/dnf packages, npm, uv, or an official script).
install_generic() { # uses TOOL_JSON
  local spec apt dnf npm uv script cmd
  if jq -e '.name == "grok" and (.custom != true)' >/dev/null <<<"$TOOL_JSON"; then
    install_grok
    return
  fi
  spec="$(jq -c '.linux' <<<"$TOOL_JSON")"
  cmd="$(jq -r '.command // empty' <<<"$TOOL_JSON")"
  apt="$(jq -r '(.apt // []) | join(" ")' <<<"$spec")"
  dnf="$(jq -r '(.dnf // []) | join(" ")' <<<"$spec")"
  npm="$(jq -r '.npm // empty' <<<"$spec")"
  uv="$(jq -r '.uv // empty' <<<"$spec")"
  script="$(jq -r '.script // empty' <<<"$spec")"
  if [ -n "$apt$dnf" ]; then
    case "$PM" in
      apt) [ -n "$apt" ] || { warn "No Debian/Ubuntu package is listed for this tool."; return 1; }
        # shellcheck disable=SC2086
        pm_update_once && pm_install $apt || return 1 ;;
      dnf) [ -n "$dnf" ] || { warn "No Fedora package is listed for this tool."; return 1; }
        # shellcheck disable=SC2086
        pm_install $dnf || return 1 ;;
      *) warn "This tool installs with apt or dnf, which this Linux doesn't have."; return 1 ;;
    esac
  elif [ -n "$npm" ]; then
    npm_global "$npm" || return 1
  elif [ -n "$uv" ]; then
    have uv || { warn "Needs uv first."; return 1; }
    if uv tool list 2>/dev/null | grep -q "^$uv "; then uv tool upgrade "$uv" || return 1; else uv tool install "$uv" || return 1; fi
    use_dir "$HOME/.local/bin"
  elif [ -n "$script" ]; then
    fetch_and_run "$script" || return 1
  else
    warn "The tool list doesn't say how to install this on Linux."
    return 1
  fi
  hash -r
  [ -z "$cmd" ] || find_cmd "$cmd"
}

# ======================= server setup (--server, AH-0266) =======================
# A computer that runs AI jobs in the background (e.g. pvm-ai). The person running this is the
# operator; AI jobs run as a separate AI account (AH-0241) that holds no database key and can't
# read the operator's files. Each step checks first and only does what's missing.

# As the AI account, from a folder it can enter. Root starts it, so it never depends on your own sudo
# rules for that account. Every check made with it first checks that it works (ai_works): a check
# that only "fails" because the command never ran must not read as "the AI account can't do that".
# It gets a clean environment of its own, as hub-job gives AI jobs: nothing of yours (such as
# XDG_CONFIG_HOME) leaks in even where sudo keeps the caller's environment.
as_ai() {
  local aihome
  aihome="$(getent passwd "$AI_USER" | cut -d: -f6)"
  (cd / && $SUDO sudo -n -u "$AI_USER" -H -- env -i HOME="$aihome" USER="$AI_USER" LOGNAME="$AI_USER" \
    PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 "$@")
}
ai_works() {
  [ "$(as_ai id -un 2>/dev/null)" = "$AI_USER" ] && return 0
  warn "Couldn't run a command as the AI account '$AI_USER' (sudo -u $AI_USER), so its access can't be checked."
  return 1
}
# Whether you can open a file for writing: without following a link, creating anything or writing.
op_can_write() { "$OP_NODE" -e 'const fs = require("fs"); fs.closeSync(fs.openSync(process.argv[1], fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW));' "$1" 2>/dev/null; }
# Root-owned files and folders get the SELinux labels their place calls for (a no-op without SELinux).
fix_labels() {
  have restorecon || return 0
  $SUDO restorecon -RF "$@" >/dev/null 2>&1 || warn "Couldn't reset the SELinux labels of: $*"
}
# systemd unit values: a quoted value ("..."), and a path written as is. % is systemd's own marker.
sd_quote() { local v="$1"; v="${v//\\/\\\\}"; v="${v//\"/\\\"}"; v="${v//%/%%}"; printf '"%s"' "$v"; }
sd_path() { printf '%s' "${1//%/%%}"; }
sd_exec_arg() { local v; v="$(sd_quote "$1")"; printf '%s' "${v//\$/\$\$}"; } # ExecStart also reads $NAME

# Something the services use changed: they restart. The record of the last good start goes at once,
# so a run that stops before the restart still restarts them next time.
srv_changed() { SRV_CHANGED="$SRV_CHANGED $1"; rm -f "$INST_HOME/server-services-commit"; }
# Writes standard input to a root-owned file when it differs. $1 = file, $2 = mode (e.g. 644)
put_root_file() {
  local dest="$1" mode="$2" tmp rc=0
  tmp="$(mktemp)" || return 1
  cat >"$tmp"
  # Empty means whatever made the content failed: never install it (an empty unit file reads as masked).
  [ -s "$tmp" ] || { rm -f "$tmp"; warn "Nothing to write to $dest (making its content failed)."; return 1; }
  if $SUDO test -f "$dest" && $SUDO cmp -s "$tmp" "$dest" &&
      [ "$($SUDO stat -c '%a %U:%G' "$dest")" = "$mode root:root" ]; then
    rm -f "$tmp"; return 0
  fi
  { $SUDO test -d "$(dirname "$dest")" || $SUDO install -d -m 755 "$(dirname "$dest")"; } && $SUDO install -m "$mode" -o root -g root "$tmp" "$dest" || rc=1
  rm -f "$tmp"
  [ "$rc" = 0 ] && srv_changed "$dest"
  return "$rc"
}
# A folder with this owner:group and mode (e.g. 2750), created if missing.
ensure_dir() { # $1 = folder, $2 = mode, $3 = owner:group
  $SUDO mkdir -p "$1" && $SUDO chown "$3" "$1" && $SUDO chmod "$2" "$1"
}
version_at_least() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; } # $1 >= $2
# The operator's own hub, from / so it doesn't record the current folder as a project, and without
# starting any job (a hub command may otherwise start the next job on its way out).
hub_op() { (cd / && HUB_HOME="$OP_HUB_DIR" HUB_NO_DISPATCH=1 "$OP_NODE" "$INSTALL_DIR/bin/hub.js" "$@"); }

# Stage 2: the AI account
# An account that already exists is only used when it's an ordinary login account of its own: the
# installer locks its password, takes over its home folder and gives its group the project folders,
# so a system account (like nobody or www-data) or a shared group must never be picked up by mistake.
ai_account_ok() {
  local uid gid uidmin base home members others
  IFS=: read -r _ _ uid gid _ home _ < <(getent passwd "$AI_USER")
  uidmin="$(awk '$1 == "UID_MIN" {print $2}' /etc/login.defs 2>/dev/null)"; uidmin="${uidmin:-1000}"
  base="$($SUDO useradd -D 2>/dev/null | sed -n 's/^HOME=//p')"; base="${base%/}"; base="${base:-/home}"
  if ! [[ "$uid" =~ ^[0-9]+$ ]] || [ "$uid" -lt "$uidmin" ] || [ "$uid" = 65534 ]; then
    warn "'$AI_USER' is a system account (uid $uid). Choose a new name with --ai-user; the installer creates it."; return 1
  fi
  if [ "$(getent group "$gid" | cut -d: -f1)" != "$AI_USER" ]; then
    warn "'$AI_USER' doesn't have a group of its own (its main group isn't named $AI_USER). Choose a new name with --ai-user."; return 1
  fi
  members="$(getent group "$AI_USER" | cut -d: -f4 | tr ',' '\n' | grep -vxF "$AI_USER" | paste -sd, -)" # some systems list it in its own group
  others="$(getent passwd | awk -F: -v g="$gid" -v u="$AI_USER" '$4 == g && $1 != u {print $1}' | paste -sd, -)"
  if [ -n "$members$others" ]; then
    warn "Other accounts share the group '$AI_USER' (${members}${members:+${others:+,}}${others}). The AI account's group must be its own. Choose a new name with --ai-user."; return 1
  fi
  if [ "$(id -G "$AI_USER")" != "$gid" ]; then
    warn "'$AI_USER' is also in other groups ($(id -nG "$AI_USER")). The AI account must be in its own group only. Choose a new name with --ai-user."; return 1
  fi
  case "$home" in "$base"/?*) ;; *)
    warn "'$AI_USER' has its home folder at '$home', not under $base. Choose a new name with --ai-user."; return 1 ;;
  esac
  [ "$(getent passwd | awk -F: -v h="$home" '$6 == h' | wc -l)" = 1 ] ||
    { warn "Another account shares the home folder $home. Choose a new name with --ai-user."; return 1; }
}
# Agent Hub's own folder: you run it, both services run it as you, and the root-owned copy for the AI
# account is made from it. So neither it, anything in it, nor any folder above it may be changeable by
# the AI account. Checked before the installer runs anything from it.
install_dir_safe() {
  local real="$INSTALL_DIR" p owner u acls bad
  have getfacl || { pm_update_once && pm_install acl; } || { warn "Needs the 'acl' package (getfacl)."; return 1; }
  case "$real/" in "$(realpath -m "$SRV_ROOT")"/*)
    warn "Agent Hub's own folder ($real) is inside $SRV_ROOT, where the AI account can change files. Keep it in your home folder (the default, ~/agent-hub)."; return 1 ;;
  esac
  # Every folder above it (and it): yours or root's, not writable by every account, and not writable
  # by any AI account here now. (Another group's write bits don't matter: an AI account is in its own
  # group only, see ai_account_ok; root still checks group and extra entries inside the folder.)
  p="$real"
  while :; do
    if [ -e "$p" ]; then # (not made yet on a first run: the folders above it still count)
      owner="$(stat -c %U "$p")" || return 1
      if [ "$owner" != root ] && [ "$owner" != "$OP_USER" ]; then
        warn "$p (above or in Agent Hub's folder) belongs to $owner, who could replace Agent Hub. Keep Agent Hub in your home folder."; return 1
      fi
      if [ -n "$($SUDO find "$p" -maxdepth 0 -perm -0002 ! -perm -1000 -print 2>/dev/null)" ]; then
        warn "Other accounts can change $p (above or in Agent Hub's folder), so they could replace Agent Hub. Keep Agent Hub in your home folder, closed to other accounts (chmod 700 \"$HOME\")."; return 1
      fi
      for u in "$AI_USER" "${PREV_AI_USER:-}"; do
        [ -n "$u" ] && id "$u" >/dev/null 2>&1 || continue
        if (AI_USER="$u"; as_ai test -w "$p") 2>/dev/null; then
          warn "The AI account '$u' can change $p (above or in Agent Hub's folder), so it could replace Agent Hub. Keep Agent Hub in your home folder, closed to other accounts (chmod 700 \"$HOME\")."; return 1
        fi
      done
    fi
    [ "$p" = / ] && break
    p="$(dirname "$p")"
  done
  [ -d "$real" ] || return 0
  # Inside it, looked at by root (so a folder the AI account can't list hides nothing): everything,
  # links included, is yours or root's; nothing is writable by other accounts or has extra entries;
  # and no link points outside it.
  bad="$($SUDO find "$real" \( \( ! -user "$OP_USER" ! -user root \) -o \( ! -type l \( -perm -0002 -o \( -perm -0020 ! -group "$OP_GROUP" ! -group root \) \) \) \) -print -quit 2>/dev/null)" || return 1
  acls="$($SUDO getfacl -R -P -s -p "$real" 2>/dev/null)" || { warn "Couldn't read the permissions in Agent Hub's folder ($real)."; return 1; }
  if [ -z "$bad" ] && [ -z "$acls" ]; then
    local to
    while IFS= read -r -d '' p; do
      to="$($SUDO readlink "$p")"; case "$to" in /*) ;; *) to="$(dirname "$p")/$to" ;; esac
      case "$(realpath -m "$to")/" in "$real"/*) ;; *) bad="$p links to $to, outside it"; break ;; esac
    done < <($SUDO find "$real" -type l -print0 2>/dev/null)
  elif [ -n "$bad" ]; then
    bad="$bad belongs to another account or other accounts can change it"
  else
    bad="something in it has extra permissions (ACLs)"
  fi
  if [ -n "$bad" ]; then
    warn "Agent Hub's folder ($real) must be only yours, but $bad."; return 1
  fi
}
s_ai_account() {
  local g bad="" aihome runas existed=0
  # An account that already exists could already be running AI jobs: Agent Hub's own folder must be
  # out of its reach before the installer runs anything from there.
  if id "$AI_USER" >/dev/null 2>&1; then
    existed=1
    ai_account_ok && ai_works || return 1
  fi
  install_dir_safe || return 1
  # hub starts jobs as jobs.runAs. Changing the AI account here (--ai-user) while hub still names
  # another would move the folders and the sudo rule away from the account hub uses: refuse first.
  runas="$(hub_op config get jobs.runAs --json)" && runas="$(jq -r '.value // empty' <<<"$runas")" ||
    { warn "Couldn't read jobs.runAs with your hub (hub config get jobs.runAs)."; return 1; }
  if [ -n "$runas" ] && [ "$runas" != "$AI_USER" ]; then
    warn "hub runs AI jobs as '$runas' (jobs.runAs), not '$AI_USER'. Run this with --ai-user $runas, or first clear it yourself (hub config unset jobs.runAs) to switch to '$AI_USER'."
    return 1
  fi
  if [ "$existed" = 0 ]; then
    note "Creating the AI account '$AI_USER' (its own group, no password login)."
    $SUDO useradd --create-home --user-group --shell /bin/bash "$AI_USER" || return 1
    ai_account_ok && ai_works && install_dir_safe || return 1
  fi
  $SUDO usermod -L "$AI_USER" >/dev/null 2>&1 || true # no password login; sudo -u still works
  aihome="$(getent passwd "$AI_USER" | cut -d: -f6)"
  [ -n "$aihome" ] && $SUDO test -d "$aihome" && ! $SUDO test -L "$aihome" || { warn "The AI account '$AI_USER' has no home folder."; return 1; }
  $SUDO chown "$AI_USER:$AI_USER" "$aihome" && $SUDO chmod 700 "$aihome" || return 1
  for g in $(id -nG "$AI_USER"); do
    case "$g" in sudo | wheel | adm | admin | root | docker | lxd | libvirt) bad="$bad $g" ;; esac
  done
  if [ -n "$bad" ]; then
    warn "The AI account is in admin group(s):$bad. Remove it from each (sudo gpasswd -d $AI_USER <group>); the installer never changes that for you."
    return 1
  fi
  ai_works || return 1
  if as_ai test -x "$HOME" 2>/dev/null || as_ai test -r "$HOME" 2>/dev/null; then
    warn "The AI account can get into your home folder ($HOME). Close it with:  chmod 700 \"$HOME\""
    return 1
  fi
  # Remembered only now that it checked out, so a name that was refused isn't used by the next run.
  jq --arg u "$AI_USER" --arg d "$(realpath -e "$INSTALL_DIR")" '.aiUser = $u | .installDir = $d' "$SERVER_FILE" >"$SERVER_FILE.tmp" &&
    mv "$SERVER_FILE.tmp" "$SERVER_FILE" || return 1
  note "AI account '$AI_USER': home $aihome (only it can open it), no admin groups, can't open $HOME."
}

# Stage 3: folders, permissions and git safety
s_folders() {
  local t ok=1 d gitv acl="u:$OP_USER:rwX,g:$AI_USER:rwX"
  have setfacl || { pm_update_once && pm_install acl; } || { warn "Needs the 'acl' package (setfacl)."; return 1; }
  ai_works || return 1
  printf 'd /run/agent-hub 2750 %s %s -\n' "$OP_USER" "$AI_USER" | put_root_file /etc/tmpfiles.d/agent-hub.conf 644 || return 1
  if have systemd-tmpfiles; then $SUDO systemd-tmpfiles --create /etc/tmpfiles.d/agent-hub.conf || return 1; fi
  ensure_dir /run/agent-hub 2750 "$OP_USER:$AI_USER" || return 1
  ensure_dir "$SRV_ROOT" 755 root:root || return 1
  ensure_dir "$SHARE_DIR" 2750 "$OP_USER:$AI_USER" || return 1
  # Sticky (the 1 in 3770): neither account can rename or remove the other's folders at the top
  # level, so a project folder (or the check folder below) can't be swapped for a link by the other.
  ensure_dir "$PROJECTS_DIR" 3770 "$OP_USER:$AI_USER" || return 1
  # Both accounts can change everything in the project folders, including what the other creates.
  # Root sets this on the folder itself only, never on what's inside it: the AI account can change
  # what's inside (and could leave links there that point elsewhere). The inherited (default) entries
  # pass it on to everything made in it from now on; hub project move gives a moved folder the same.
  if [ -n "$PREV_AI_USER" ] && [ "$PREV_AI_USER" != "$AI_USER" ]; then
    # All entries go, not just that group's: if its account was removed, its entry is only a number
    # that a future account could get. The ones below are then set again.
    note "The AI account changed from '$PREV_AI_USER' to '$AI_USER': taking '$PREV_AI_USER' off $PROJECTS_DIR and $SHARE_DIR."
    for d in "$PROJECTS_DIR" "$SHARE_DIR"; do $SUDO setfacl -b "$d" || return 1; done
    note "Project folders already in it still let '$PREV_AI_USER' in; each folder's owner can remove that (setfacl -R -x g:$PREV_AI_USER <folder>)."
  fi
  $SUDO setfacl -m "$acl" "$PROJECTS_DIR" && $SUDO setfacl -d -m "$acl" "$PROJECTS_DIR" || return 1
  # Review copies: you write them (you own everything in it), the AI account only reads them. An
  # entry, not just the folder's group, because you aren't in the AI account's group, so your hub
  # can't keep setgid on the folders it makes.
  $SUDO setfacl -m "g:$AI_USER:rX" "$SHARE_DIR" && $SUDO setfacl -d -m "g:$AI_USER:rX" "$SHARE_DIR" || return 1
  # Checked both ways by really doing it, not assumed and not asked (test -w can answer from the
  # mode bits alone and miss these entries). Each side uses a strict umask, as the AI tools may.
  # The check folder is made with plain mkdir (never changed afterwards, so nothing can be swapped in
  # between), and the sticky projects folder keeps the AI account from renaming it. You never write
  # through anything the AI account made: its file is only opened for writing, without following a
  # link and without creating anything (op_can_write).
  t="$PROJECTS_DIR/.install-check-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  (umask 077; mkdir "$t") || { warn "You can't create folders in $PROJECTS_DIR."; return 1; }
  if ! as_ai sh -c 'umask 077; mkdir "$1/ai" && echo ai >"$1/ai/a"' _ "$t"; then
    ok=0; warn "The AI account can't create folders in $PROJECTS_DIR."
  elif ! op_can_write "$t/ai/a"; then
    ok=0; warn "You can't change files the AI account creates in $PROJECTS_DIR."
  elif ! (umask 077; set -C; echo op >"$t/b"); then
    ok=0; warn "You can't create files in $PROJECTS_DIR."
  elif ! as_ai sh -c 'umask 077; set -C; echo ai >>"$1/b" && echo ai >"$1/c"' _ "$t"; then
    ok=0; warn "The AI account can't change files or folders you create in $PROJECTS_DIR."
  fi
  rm -rf "$t" || warn "Couldn't remove the test folder $t; remove it yourself."
  [ "$ok" = 1 ] || return 1
  # The share folder: the AI account reads what you put there and can't change or add anything.
  t="$SHARE_DIR/.install-check-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  if ! (umask 077; mkdir "$t" && set -C && echo op >"$t/b" && chmod 640 "$t/b"); then
    ok=0; warn "You can't create files in $SHARE_DIR."
  elif ! as_ai cat "$t/b" >/dev/null 2>&1; then
    ok=0; warn "The AI account can't read what you put in $SHARE_DIR."
  else
    for d in "$SHARE_DIR" "$t"; do
      as_ai sh -c 'set -C; : >"$1/.ai-write-check"' _ "$d" 2>/dev/null || continue
      ok=0; warn "The AI account can add files to $d; it should only read what's in $SHARE_DIR."
      $SUDO rm -f "$d/.ai-write-check"
    done
    if as_ai sh -c ': >>"$1"' _ "$t/b" 2>/dev/null; then ok=0; warn "The AI account can change files you put in $SHARE_DIR; it should only read them."; fi
  fi
  rm -rf "$t" || warn "Couldn't remove the test folder $t; remove it yourself."
  [ "$ok" = 1 ] || return 1
  # Git refuses folders another account owns unless they're listed as safe, for each account.
  gitv="$(git version | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -1)"
  safe_dirs=()
  if version_at_least "$gitv" 2.46; then
    safe_dirs+=("$PROJECTS_DIR/*") # git 2.46+ understands a /* prefix
  else
    GIT_OLD_NOTE="git $gitv lists each project folder as safe one by one: after you add a project folder to $PROJECTS_DIR, run this installer again (or update git to 2.46 or later)."
  fi
  for d in "$PROJECTS_DIR"/*/; do [ -d "$d" ] && [ ! -L "${d%/}" ] && safe_dirs+=("${d%/}"); done
  for d in ${safe_dirs[@]+"${safe_dirs[@]}"}; do
    git config --global --get-all safe.directory 2>/dev/null | grep -qxF "$d" || git config --global --add safe.directory "$d" || return 1
    as_ai git config --global --get-all safe.directory 2>/dev/null | grep -qxF "$d" || as_ai git config --global --add safe.directory "$d" || return 1
  done
  jq --arg u "$AI_USER" '.foldersFor = $u' "$SERVER_FILE" >"$SERVER_FILE.tmp" && mv "$SERVER_FILE.tmp" "$SERVER_FILE" || return 1
  note "$SHARE_DIR (review copies) and $PROJECTS_DIR (project folders, both accounts can change them) are ready."
  [ -z "${GIT_OLD_NOTE:-}" ] || warn "$GIT_OLD_NOTE"
}

# Stage 4a: Node.js for the AI account, from nodejs.org, checked against its published checksums
s_system_node() {
  local arch ver dir file tmp c d
  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64 | arm64) arch=arm64 ;; *) warn "No Node.js download for $(uname -m)."; return 1 ;; esac
  ver="$(curl -fsSL https://nodejs.org/dist/index.json | jq -r '[.[] | select(.lts != false)][0].version // empty')"
  [[ "$ver" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { warn "Couldn't read the current Node.js LTS version from nodejs.org (got '$ver')."; return 1; }
  dir="/opt/node-$ver"
  if ! $SUDO test -x "$dir/bin/node"; then
    note "Installing Node.js $ver (LTS) in $dir, owned by root."
    tmp="$(mktemp -d)"; file="node-$ver-linux-$arch.tar.gz"
    if ! curl -fsSL -o "$tmp/$file" "https://nodejs.org/dist/$ver/$file" ||
        ! curl -fsSL -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/$ver/SHASUMS256.txt"; then
      rm -rf "$tmp"; warn "Couldn't download Node.js $ver."; return 1
    fi
    if ! (cd "$tmp" && grep -E "^[0-9a-f]{64}  $file\$" SHASUMS256.txt | sha256sum -c --status -); then
      rm -rf "$tmp"; warn "The Node.js download doesn't match nodejs.org's checksum; not installing it."; return 1
    fi
    $SUDO rm -rf "$dir.part" && $SUDO mkdir -p "$dir.part" &&
      $SUDO tar -xzf "$tmp/$file" -C "$dir.part" --strip-components=1 --no-same-owner &&
      $SUDO chown -R root:root "$dir.part" && $SUDO chmod -R u+rwX,go=rX "$dir.part" &&
      $SUDO mv "$dir.part" "$dir" || { rm -rf "$tmp"; $SUDO rm -rf "$dir.part"; return 1; }
    rm -rf "$tmp"
  fi
  fix_labels "$dir"
  $SUDO install -d -m 755 /usr/local/bin || return 1
  for c in node npm npx; do
    if [ "$($SUDO readlink "/usr/local/bin/$c" 2>/dev/null)" != "$dir/bin/$c" ]; then
      $SUDO ln -sfn "$dir/bin/$c" "/usr/local/bin/$c" || return 1
      srv_changed "/usr/local/bin/$c" # the services restart onto the new Node
    fi
  done
  NODE_DIR="$dir" # older versions are removed once the services run on this one (old_node_cleanup)
  # A hand-made npm under /usr/local/lib (pvm-ai, Dec 9) is unused once npm links to $dir: remove it
  # when it's the only thing there and nothing links to it.
  if [ -d /usr/local/lib/node_modules/npm ] && [ "$(ls -A /usr/local/lib/node_modules)" = npm ] &&
      ! find /usr/local/bin -maxdepth 1 -lname '*lib/node_modules/npm*' 2>/dev/null | grep -q .; then
    $SUDO rm -rf /usr/local/lib/node_modules && note "Removed an unused copy of npm from /usr/local/lib."
  fi
  "/usr/local/bin/node" --version
}

# Older Node.js versions in /opt: removed only after the services restarted, and only when no running
# process uses one: AI jobs (and their supervisors, which start the next job) keep running through a
# restart on the Node.js they started with. One still in use is removed by a later run.
old_node_cleanup() {
  local d
  [ -n "${NODE_DIR:-}" ] || return 0
  for d in /opt/node-v*; do
    [ "$d" = "$NODE_DIR" ] || [ ! -d "$d" ] || [ -L "$d" ] && continue
    # Not a pipeline: find may also exit non-zero when a process ends while it looks (pipefail).
    if [ -n "$($SUDO find /proc -mindepth 2 -maxdepth 2 -ignore_readdir_race -name exe -lname "$d/*" -print -quit 2>/dev/null)" ]; then
      note "Keeping $d for now: a running process still uses it. A later run of this installer removes it."
    else
      $SUDO rm -rf "$d"
    fi
  done
}

# Stage 4b: hub for the AI account (root-owned, same version as yours), the job wrapper and the sudo rule
s_system_hub() {
  local commit cur new=/opt/agent-hub.new tmp
  commit="$(git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null)" || { warn "Needs the Agent Hub folder ($INSTALL_DIR) from the hub step."; return 1; }
  cur="$($SUDO cat /opt/agent-hub/.hub-commit 2>/dev/null || true)"
  if [ "$cur" != "$commit" ] || ! $SUDO test -d /opt/agent-hub/node_modules; then
    note "Installing hub ${commit:0:7} in /opt/agent-hub, owned by root, for the AI account."
    $SUDO rm -rf "$new" && $SUDO mkdir -p "$new" || return 1
    if ! git -C "$INSTALL_DIR" archive --format=tar "$commit" | $SUDO tar -x -C "$new" --no-same-owner ||
        ! (cd / && $SUDO env HOME=/root PATH=/usr/local/bin:/usr/bin:/bin npm --prefix "$new" ci --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error) ||
        ! printf '%s\n' "$commit" | $SUDO tee "$new/.hub-commit" >/dev/null ||
        ! $SUDO chown -R root:root "$new" || ! $SUDO chmod -R u+rwX,go=rX "$new"; then
      $SUDO rm -rf "$new"; return 1
    fi
    $SUDO rm -rf /opt/agent-hub.old
    if $SUDO test -e /opt/agent-hub; then $SUDO mv /opt/agent-hub /opt/agent-hub.old || return 1; fi
    $SUDO mv "$new" /opt/agent-hub && $SUDO rm -rf /opt/agent-hub.old || return 1
    fix_labels /opt/agent-hub
  fi
  printf '#!/bin/sh\nexec /usr/local/bin/node /opt/agent-hub/bin/hub.js "$@"\n' | put_root_file /usr/local/bin/hub 755 || return 1
  tmp="$(mktemp)"
  git -C "$INSTALL_DIR" show "$commit:scripts/hub-job" >"$tmp" && [ -s "$tmp" ] && put_root_file /usr/local/libexec/hub-job 755 <"$tmp" ||
    { rm -f "$tmp"; warn "Couldn't install the job wrapper (scripts/hub-job)."; return 1; }
  # sudo uses the LAST rule that matches, and reads /etc/sudoers.d in name order: zz- puts this rule
  # after any broader rule for you there (such as "you ALL=(ALL) ALL", which would ask for a password).
  # Anything run as the AI account from a terminal (this installer's own AI-account run, sudo -iu) gets
  # a terminal of its own, so a program in the AI account's home can't type into yours (TIOCSTI) or
  # keep reading it after it ends. Some sudo versions don't do this by default.
  { printf 'Defaults>%s use_pty\n' "$AI_USER"
    printf '%s ALL=(%s) NOPASSWD: /usr/local/libexec/hub-job\n' "$OP_USER" "$AI_USER"; } >"$tmp"
  if ! $SUDO visudo -cqf "$tmp" >/dev/null; then rm -f "$tmp"; warn "The sudo rule didn't pass visudo's check."; return 1; fi
  put_root_file /etc/sudoers.d/zz-agent-hub 440 <"$tmp" || { rm -f "$tmp"; return 1; }
  rm -f "$tmp"
  # The earlier name, from a hand setup (AH-0241) or an older installer: removed when it holds only this kind of rule.
  if $SUDO test -f /etc/sudoers.d/agent-hub; then
    if ! $SUDO grep -vE '^[[:space:]]*(#|$)' /etc/sudoers.d/agent-hub | grep -qvE '^[a-z_][a-z0-9_-]* ALL=\([a-z_][a-z0-9_-]*\) NOPASSWD: /usr/local/libexec/hub-job$'; then
      $SUDO rm -f /etc/sudoers.d/agent-hub && note "Removed /etc/sudoers.d/agent-hub (the rule is now in /etc/sudoers.d/zz-agent-hub)."
    else
      warn "/etc/sudoers.d/agent-hub has rules this installer didn't write; check it and remove it if it's only the hub-job rule."
    fi
  fi
  fix_labels /usr/local/bin/hub /usr/local/libexec/hub-job /etc/sudoers.d/zz-agent-hub
  # Tried for real, without a password and ignoring the one you just typed (-k): allowed, hub-job
  # starts and stops at once with its usage message (exit 2); refused, sudo itself exits 1.
  local rc=0
  sudo -k -n -u "$AI_USER" /usr/local/libexec/hub-job >/dev/null 2>&1 || rc=$?
  [ "$rc" = 2 ] ||
    { warn "sudo doesn't let you start /usr/local/libexec/hub-job as $AI_USER without a password (check that /etc/sudoers includes /etc/sudoers.d and that no later rule overrides it)."; return 1; }
  note "/opt/agent-hub is hub ${commit:0:7}; you may start /usr/local/libexec/hub-job as $AI_USER, and nothing else."
}

# Stages 5 and 6: the AIs for the AI account, installed and signed in as that account. This same
# installer runs again as the AI account, from the root-owned copy in /opt/agent-hub (the commit the
# server-hub step just installed), with a clean environment: nothing of yours reaches it. It runs twice:
# first to install the AIs (its output goes into this run's log), then for the sign-ins, which talk to
# your terminal directly and never go into the log.
ai_account_run() { # $1 = --ai-account or --ai-account-signins; uses aihome and ci_cloud from s_ai_tools
  (cd / && $SUDO sudo -n -u "$AI_USER" -H -- env -i HOME="$aihome" USER="$AI_USER" LOGNAME="$AI_USER" SHELL=/bin/bash \
    PATH="$aihome/.local/bin:$aihome/.npm-global/bin:$aihome/.bun/bin:$aihome/.grok/bin:/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8 TERM="${TERM:-dumb}" \
    AGENT_HUB_SKIP_LOGIN="$SKIP_LOGIN" AGENT_HUB_SKIP="${AGENT_HUB_SKIP:-}" AGENT_HUB_CI_OR_CLOUD="$ci_cloud" \
    bash /opt/agent-hub/install.sh "$1")
}
s_ai_tools() {
  local aihome
  aihome="$(getent passwd "$AI_USER" | cut -d: -f6)"
  [ -n "$aihome" ] || { warn "Can't find $AI_USER's home folder."; return 1; }
  $SUDO test -f /opt/agent-hub/install.sh || { warn "/opt/agent-hub/install.sh is missing (the server-hub step installs it)."; return 1; }
  # Hub's rule: no subscription sign-ins in CI or the cloud. The clean environment below drops the
  # variables that show it, so the answer (their names only) is passed on.
  local ci_cloud
  ci_cloud="$("$OP_NODE" --input-type=module -e 'const m = await import(process.argv[1]); console.log(m.detectCiOrCloud(process.env).join(","));' "$INSTALL_DIR/src/signin-guard.js")" ||
    { warn "Couldn't check whether this is CI or the cloud (src/signin-guard.js)."; return 1; }
  note "Installing the AIs for $AI_USER, as $AI_USER (in $aihome)."
  local rc=0 rc2=0
  ai_account_run --ai-account || rc=$?
  [ "$rc" = 0 ] || warn "Some of $AI_USER's AIs didn't install: see its summary above. Carrying on with the sign-ins for the rest."
  # The sign-ins read your keyboard. Their input, output and errors are your terminal itself, not this
  # run's log: sudo-rs (Ubuntu 26.04's sudo) doesn't pass your keyboard on to a sudo inside a sudo
  # when the output goes to a pipe (the log), so the questions showed but Enter never reached them.
  # Without a terminal (CI, or a run with no keyboard), they run as before and say what's missing.
  # Ctrl+C during a sign-in skips that sign-in; it doesn't stop this installer.
  trap ':' INT
  if (: </dev/tty >/dev/tty) 2>/dev/null; then
    note "Now the sign-ins for $AI_USER: on your screen only, so links, codes and tokens stay out of the log."
    note "(The switch-jobs step below lists which AIs ended up signed in.)"
    ai_account_run --ai-account-signins </dev/tty >/dev/tty 2>&1 || rc2=$?
  else
    ai_account_run --ai-account-signins || rc2=$?
  fi
  trap - INT
  [ "$rc2" = 0 ] || warn "Some of $AI_USER's sign-ins aren't done: run this installer again (from a terminal) to finish them."
  [ "$rc" = 0 ] && [ "$rc2" = 0 ]
}

# Stage 7: AI jobs switch to the AI account (jobs.runAs) only once hub itself, through the job wrapper
# and the sudo rule, finds at least one AI signed in as that account, and its GitHub token works.
# person.operatorUid is set first, so person-only commands (approvals, settings) need your user ID.
s_switch_jobs() {
  local runas rows signed
  set_op_setting person.operatorUid "$(id -u)" || return 1
  runas="$(hub_op config get jobs.runAs --json)" && runas="$(jq -r '.value // empty' <<<"$runas")" ||
    { warn "Couldn't read jobs.runAs with your hub (hub config get jobs.runAs)."; return 1; }
  rows="$(hub_op signin --user "$AI_USER" --json)" && jq -e 'length > 0' >/dev/null 2>&1 <<<"$rows" ||
    { warn "Couldn't check the AI sign-ins as $AI_USER (hub signin --user $AI_USER)."; return 1; }
  jq -r '.[] | "    \(.agent): \(if .signedIn then "signed in" else .kind end)\(if .detail then " (\(.detail))" else "" end)"' <<<"$rows"
  signed="$(jq '[.[] | select(.signedIn)] | length' <<<"$rows")"
  # The AI account's GitHub token, checked every run (it can expire or be replaced), the same way as
  # its own run checks it (gh_token_state, run as the AI account).
  local ghstate
  ghstate="$(as_ai bash -c "$(declare -f gh_accounts gh_token_state); gh_token_state" 2>/dev/null)" || ghstate="bad couldn't check it"
  case "$ghstate" in ok\ *) note "    GitHub: fine-grained token for ${ghstate#ok }" ;; *) note "    GitHub: ${ghstate#bad }" ;; esac
  if [ "$SKIP_LOGIN" = 1 ] && [ "$signed" -eq 0 ] && [ "$runas" != "$AI_USER" ]; then
    note "Not switching AI jobs to $AI_USER: sign-ins were skipped (AGENT_HUB_SKIP_LOGIN=1)."
    return 0
  fi
  local gaps=""
  [ "$signed" -gt 0 ] || gaps="no AI is signed in as $AI_USER"
  case "$ghstate" in ok\ *) ;; none) gaps="${gaps:+$gaps; }$AI_USER has no GitHub token, so its jobs couldn't push their work" ;; *) gaps="${gaps:+$gaps; }$AI_USER's GitHub sign-in can't be used (${ghstate#bad })" ;; esac
  if [ "$runas" = "$AI_USER" ]; then
    [ -z "$gaps" ] || { warn "AI jobs run as $AI_USER, but $gaps. Run this again to fix it."; return 1; }
    note "AI jobs run as $AI_USER."
    return 0
  fi
  [ -z "$gaps" ] || { warn "Not switching AI jobs to $AI_USER yet: $gaps. Run this again to sign in."; return 1; }
  set_op_setting jobs.runAs "$AI_USER" || return 1
  note "AI jobs now run as $AI_USER ($signed AI(s) signed in). The loop is unchanged (hub loop status)."
  note "To go back to running them as you:  hub config set jobs.runAs \"\""
}

# Stage 4c: broker settings, then the broker and the background service, as system services.
# Both run Node from /usr/local/bin (root-owned, from the server-node step), not your own copy in your
# home folder, which systemd may not be allowed to start (SELinux).
server_unit() { # $1 = description, $2 = hub arguments, $3 = extra [Unit] lines, $4 = extra [Service] lines
  cat <<UNIT
# Written by the Agent Hub installer (install.sh --server); it rewrites this file on every run.
[Unit]
Description=$1
After=network-online.target
Wants=network-online.target
${3:-}
[Service]
User=$OP_USER
Group=$OP_GROUP
Environment=$(sd_quote "HOME=$HOME")
Environment=$(sd_quote "HUB_HOME=$OP_HUB_DIR")
Environment=$(sd_quote "PATH=$OP_PATH")
${OP_ENV:-}
WorkingDirectory=$(sd_path "$HOME")
UMask=0077
ExecStart=/usr/local/bin/node $(sd_exec_arg "$INSTALL_DIR/bin/hub.js") $2
Restart=on-failure
RestartSec=10
${4:-}
[Install]
WantedBy=multi-user.target
UNIT
}
set_op_setting() { # $1 = key, $2 = value; only writes when it differs (and then the services restart)
  local cur
  cur="$(hub_op config get "$1" --json 2>/dev/null | jq -r '.value // empty')"
  [ "$cur" = "$2" ] && return 0
  hub_op config set "$1" "$2" >/dev/null || { warn "Couldn't set $1 (hub config set $1 $2)."; return 1; }
  srv_changed "$1"
}
s_services() {
  local svc restart commit runas state="$INST_HOME/server-services-commit" user_unit="$HOME/.config/systemd/user/agent-hub.service"
  # SRV_CHANGED already holds what the earlier steps changed (tmpfiles, hub, wrapper, sudo rule):
  # any of it means the services restart.
  OP_PATH="$(server_path)" # now that the server-node step has made /usr/local/bin
  set_op_setting jobs.brokerSocket /run/agent-hub/broker.sock || return 1
  set_op_setting jobs.shareDir "$SHARE_DIR" || return 1
  # Not in a pipeline: put_root_file must run in this shell so SRV_CHANGED reaches the restart check.
  put_root_file /etc/systemd/system/agent-hub-broker.service 644 \
    < <(server_unit "Agent Hub job broker: runs AI jobs' hub commands as $OP_USER (AH-0241)" broker "") || return 1
  put_root_file /etc/systemd/system/agent-hub.service 644 \
    < <(server_unit "Agent Hub background service (hub daemon run); the loop itself stays off until you run hub loop on" "daemon run" \
      $'After=agent-hub-broker.service\nWants=agent-hub-broker.service' \
      $'# A restart (an update) stops only the daemon: AI jobs it started keep running and the new\n# daemon picks them up, as with hub daemon stop/start. Without this, systemd stops the whole group.\nKillMode=process') || return 1
  fix_labels /etc/systemd/system/agent-hub-broker.service /etc/systemd/system/agent-hub.service /etc/tmpfiles.d/agent-hub.conf
  if [ ! -d /run/systemd/system ]; then
    note "systemd isn't running here, so the services were written but not started."
    old_node_cleanup
    return 0
  fi
  if [ -f "$user_unit" ]; then # the README's older per-user service: replaced by the system one
    note "Replacing your own background service ($user_unit) with the system service."
    systemctl --user disable --now agent-hub.service >/dev/null 2>&1 || true
    mv "$user_unit" "$user_unit.replaced-by-install-server" || return 1
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  commit="$(git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null)"
  restart=0
  [ -n "$SRV_CHANGED" ] && restart=1
  [ "$(cat "$state" 2>/dev/null)" = "$commit" ] || restart=1
  # A broker socket left from another AI account would refuse the new one's jobs.
  [ ! -S /run/agent-hub/broker.sock ] || [ "$(stat -c %G /run/agent-hub/broker.sock)" = "$AI_USER" ] || restart=1
  $SUDO systemctl daemon-reload || return 1
  # The background service starts AI jobs once the loop is on. Until hub knows which account they
  # run as (jobs.runAs, set by a later step), they would run as you, with your files and the
  # database key: so it's installed, but only switched on once jobs.runAs is set.
  runas="$(hub_op config get jobs.runAs --json)" && runas="$(jq -r '.value // empty' <<<"$runas")" ||
    { warn "Couldn't read jobs.runAs with your hub (hub config get jobs.runAs)."; return 1; }
  local services=agent-hub-broker
  if [ -n "$runas" ]; then
    services="agent-hub-broker agent-hub"
    # A daemon started by hand (hub daemon start) must be gone before the service starts its own:
    # hub daemon stop only asks it to stop after its current pass, so wait for it.
    if ! $SUDO systemctl is-active --quiet agent-hub.service &&
        hub_op daemon status --json 2>/dev/null | jq -e '.running == true' >/dev/null 2>&1; then
      note "Stopping the background process you started by hand (it finishes its current pass first)."
      hub_op daemon stop >/dev/null 2>&1 || true
      local waited=0
      while hub_op daemon status --json 2>/dev/null | jq -e '.running == true' >/dev/null 2>&1; do
        [ "$waited" -lt 300 ] || { warn "The background process you started by hand is still running after 5 minutes; stop it (hub daemon stop) and run this again."; return 1; }
        sleep 5; waited=$((waited + 5))
      done
    fi
  elif $SUDO systemctl is-enabled --quiet agent-hub.service 2>/dev/null || $SUDO systemctl is-active --quiet agent-hub.service; then
    note "Switching off agent-hub.service: jobs.runAs isn't set, so its AI jobs would run as you."
    $SUDO systemctl disable --now --quiet agent-hub.service || return 1
  fi
  for svc in $services; do
    $SUDO systemctl enable --quiet "$svc.service" || return 1
    if [ "$restart" = 1 ]; then $SUDO systemctl restart "$svc.service"; else $SUDO systemctl start "$svc.service"; fi
  done
  sleep 3
  for svc in $services; do
    if ! $SUDO systemctl is-active --quiet "$svc.service"; then
      warn "$svc.service isn't running. Its last messages:"
      $SUDO journalctl -u "$svc.service" -n 15 --no-pager 2>/dev/null | sed 's/^/    /'
      return 1
    fi
  done
  printf '%s\n' "$commit" >"$state"
  old_node_cleanup
  if [ -n "$runas" ]; then
    note "agent-hub-broker and agent-hub are running (start at boot); AI jobs run as $runas. The loop is unchanged (hub loop status)."
  else
    note "agent-hub-broker is running (starts at boot). agent-hub.service is installed but off until jobs.runAs is set (a later installer step), so no AI job runs as you."
    if hub_op daemon status --json 2>/dev/null | jq -e '.running == true' >/dev/null 2>&1; then
      warn "A background process you started by hand (hub daemon start) is still running, and its AI jobs run as you. The installer leaves it alone."
    fi
  fi
}

# Project folders still outside $PROJECTS_DIR: listed with the command that moves each one.
server_unmoved_projects() {
  hub_op project --json 2>/dev/null | jq -r --arg p "$PROJECTS_DIR/" \
    '(.projectFolders // {}) | to_entries[] | select(.value | startswith($p) | not) | "\(.key)\t\(.value)"' 2>/dev/null
}

# ======================= the tool list and your choices =======================

# The folder hub itself reads its settings from (HUB_HOME, as src/config.js reads it), so the
# operator's hub and the server services use the same one. The installer never changes HUB_HOME.
OP_HUB_DIR="${HUB_HOME:-$HOME/.agent-hub}"
INST_HOME="${AGENT_HUB_HOME:-$OP_HUB_DIR}" # the installer's own files (tools.json, server.json), where hub tools looks too
USER_FILE="$INST_HOME/tools.json"
SERVER_FILE="$INST_HOME/server.json" # --server and --ai-user, remembered
CATALOG_URL="https://raw.githubusercontent.com/critchie18/agent-hub/main/tools.json"
json_list() { if [ "$#" -gt 0 ]; then printf '%s\n' "$@" | jq -R . | jq -cs .; else echo '[]'; fi; }
# keep order, drop repeats
JQ_UNIQ='reduce .[] as $x ([]; if index([$x]) then . else . + [$x] end)'

if ! have jq || ! have curl; then
  note "Installing curl and jq first (they're needed to read the tool list); you may be asked for your password."
  case "$PM" in
    apt) pm_update_once && pm_install curl jq ca-certificates ;;
    dnf) pm_install curl jq ca-certificates ;;
    *) false ;;
  esac || { echo "Please install curl and jq, then run this again." >&2; exit 1; }
fi
if [ "$AI_ACCOUNT" = 1 ]; then
  CATALOG="$(cat "$INSTALL_DIR/tools.json")" # the same tool list as the operator's run, never a download
elif [ -n "${AGENT_HUB_CATALOG:-}" ]; then
  CATALOG="$(cat "$AGENT_HUB_CATALOG")"
elif [ -n "${AGENT_HUB_DIR:-}" ] && [ -f "$INSTALL_DIR/tools.json" ]; then
  CATALOG="$(cat "$INSTALL_DIR/tools.json")" # a specific Agent Hub folder (used by the automated tests)
else
  CATALOG="$(curl -fsSL "$CATALOG_URL" 2>/dev/null)" || CATALOG="$(cat "$INSTALL_DIR/tools.json" 2>/dev/null)"
fi
jq -e '.tools | length > 0' >/dev/null 2>&1 <<<"$CATALOG" || { echo "Couldn't download the tool list ($CATALOG_URL). Check your internet connection and try again." >&2; exit 1; }

# Your choices: convert the older "installer-skip" file the first time. The AI account's run has no
# choices of its own: what it installs is fixed (AI_ACCOUNT_TOOLS), never read from a file in its home.
[ "$AI_ACCOUNT" = 1 ] || mkdir -p "$INST_HOME"
if [ "$AI_ACCOUNT" = 0 ] && [ ! -f "$USER_FILE" ] && [ -f "$INST_HOME/installer-skip" ]; then
  jq -n --argjson on "$(grep '^+' "$INST_HOME/installer-skip" | sed 's/^+//' | jq -R . | jq -cs .)" \
        --argjson off "$(grep -v '^+' "$INST_HOME/installer-skip" | grep . | jq -R . | jq -cs .)" \
        '{on: $on, off: $off, tools: []}' >"$USER_FILE" && mv "$INST_HOME/installer-skip" "$INST_HOME/installer-skip.migrated"
fi
USER_JSON='{"on":[],"off":[],"tools":[]}'
if [ "$AI_ACCOUNT" = 0 ] && [ -f "$USER_FILE" ]; then
  USER_JSON="$(cat "$USER_FILE")"
  jq -e . >/dev/null 2>&1 <<<"$USER_JSON" || { echo "Your tool settings file ($USER_FILE) isn't valid JSON. Fix it, or delete it to start over." >&2; exit 1; }
fi

# Names and nicknames (aliases) -> tool names; unknown names stop with the list of names
ALL_NAMES="$(jq -r --argjson u "$USER_JSON" '[(.tools + ($u.tools // []))[] | .name] | join(" ")' <<<"$CATALOG")"
resolve_name() {
  local n
  n="$(jq -r --arg n "$(tr 'A-Z' 'a-z' <<<"$1")" --argjson u "$USER_JSON" \
    '[(.tools + ($u.tools // []))[] | select(.name == $n or ((.aliases // []) | index($n)))][0].name // empty' <<<"$CATALOG")"
  if [ -z "$n" ]; then echo "Unknown tool name: '$1'." >&2; echo "Names: $ALL_NAMES" >&2; exit 2; fi
  echo "$n"
}
NO_N=() WITH_N=()
for n in ${NO[@]+"${NO[@]}"}; do NO_N+=("$(resolve_name "$n")") || exit 2; done
for n in ${WITH[@]+"${WITH[@]}"}; do WITH_N+=("$(resolve_name "$n")") || exit 2; done
if [ "${#NO_N[@]}" -gt 0 ] || [ "${#WITH_N[@]}" -gt 0 ]; then
  USER_JSON="$(jq --argjson no "$(json_list ${NO_N[@]+"${NO_N[@]}"})" --argjson with "$(json_list ${WITH_N[@]+"${WITH_N[@]}"})" "
    .comment = \"Your Agent Hub tool choices on this computer. Change them with: hub tools on <name> / hub tools off <name> / hub tools add / hub tools remove\"
    | .on = ((((.on // []) - \$no) + \$with) | $JQ_UNIQ)
    | .off = ((((.off // []) - \$with) + \$no) | $JQ_UNIQ)
    | .tools = (.tools // [])" <<<"$USER_JSON")"
  printf '%s\n' "$USER_JSON" >"$USER_FILE"
fi

# The tools for Linux, in install order (your own tools go before the setup steps), each with on/off
TOOLS="$(jq -c --argjson u "$USER_JSON" '
  (.tools | map(select(.linux))) as $c
  | (($u.tools // []) | map(select(.linux) | . + {custom: true})) as $m
  | ([$c[] | .stage != null] | index(true)) as $i
  | (if $i == null then $c + $m else $c[:$i] + $m + $c[$i:] end)
  | map(. as $t
      | (($u.off // []) | index([$t.name])) as $isOff
      | (($u.on // []) | index([$t.name])) as $isOn
      | . + {on: (if $isOff then false elif $isOn then true else ($t.default != false) end),
             why: (if $isOff then "left out" elif ($t.default == false and ($isOn | not)) then "off by default (add --with-\($t.name))" else "" end)})
' <<<"$CATALOG")"
# --ai-account: only the AIs, their plugins, uv and agent setup, all on (Muse and its plugin too: Muse does
# triage and research as the AI account). Leave one out with AGENT_HUB_SKIP. Never gcloud, hub init, its
# own Node or hub, docker or system packages.
AI_ACCOUNT_TOOLS='["uv","claude","codex","grok","antigravity","muse","claude-plugins","muse-plugin","agy-plugins","agent-setup"]'
if [ "$AI_ACCOUNT" = 1 ]; then
  TOOLS="$(jq -c --argjson set "$AI_ACCOUNT_TOOLS" 'map(select(.name as $n | $set | index([$n])) | .on = true | .why = "")' <<<"$TOOLS")"
fi
# --ai-account-signins: only the sign-ins (the --ai-account run before it installed the AIs).
[ "$AI_SIGNINS" = 0 ] || TOOLS='[]'

# --server and --ai-user: remembered in server.json
SERVER=0 AI_USER=hub-ai PREV_AI_USER=""
if [ -f "$SERVER_FILE" ] && [ "$AI_ACCOUNT" = 0 ]; then
  SERVER="$(jq -r 'if .server == true then 1 else 0 end' "$SERVER_FILE" 2>/dev/null || echo 0)"
  AI_USER="$(jq -r '.aiUser // "hub-ai"' "$SERVER_FILE" 2>/dev/null || echo hub-ai)"
  # The AI account the project folders were last set up for (older files: the remembered one)
  PREV_AI_USER="$(jq -r '.foldersFor // (if .server == true then .aiUser else empty end) // empty' "$SERVER_FILE" 2>/dev/null || true)"
fi
[ -z "$SERVER_ARG" ] || SERVER="$SERVER_ARG"
[ -z "$AI_USER_ARG" ] || AI_USER="$AI_USER_ARG"
if [ "$SERVER" = 1 ] || [ -n "$SERVER_ARG$AI_USER_ARG" ]; then
  if ! [[ "$AI_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || [ "$AI_USER" = "$(id -un)" ] || [ "$AI_USER" = root ]; then
    echo "--ai-user must be a new Linux user name such as hub-ai (not yours, not root), not '$AI_USER'." >&2; exit 2
  fi
  if [ -n "$AI_USER_ARG" ] && [ "$SERVER" != 1 ]; then echo "--ai-user goes with --server." >&2; exit 2; fi
  if [ "$SERVER" = 1 ] && [ "$(uname -s)" != Linux ]; then echo "--server is for Linux computers." >&2; exit 2; fi
  if [ "$SERVER" = 1 ] && [ "$(id -u)" -eq 0 ]; then
    echo "Run --server as the account that runs the hub (the operator), not as root; it asks for your password when it needs it." >&2; exit 1
  fi
  if [ "$LIST_ONLY" != 1 ]; then
    mkdir -p "$INST_HOME"
    # A new --ai-user is remembered once the AI account step accepts it (s_ai_account).
    old="$(cat "$SERVER_FILE" 2>/dev/null || echo '{}')"
    jq -n --argjson s "$([ "$SERVER" = 1 ] && echo true || echo false)" --arg u "$AI_USER" --arg f "$PREV_AI_USER" --argjson old "$(jq -c . <<<"$old" 2>/dev/null || echo '{}')" \
      '{comment: "Agent Hub installer: --server (this computer runs AI jobs as a separate AI account) and --ai-user. --no-server turns it off.", server: $s}
       + (if $old.aiUser then {aiUser: $old.aiUser} else {} end)
       + (if $old.installDir then {installDir: $old.installDir} else {} end)
       + (if $f != "" then {foldersFor: $f} else {} end)' >"$SERVER_FILE"
  fi
fi

LEFT_OUT="$(jq -r --argjson u "$USER_JSON" '($u.off // []) | join(" ")' <<<"$TOOLS")"
ADDED="$(jq -r '[.[] | select(.default == false and .on) | .name] | join(" ")' <<<"$TOOLS")"
OFF_NOW="$(jq -r '[.[] | select(.default == false and (.on | not) and .why != "left out") | .name] | join(" ")' <<<"$TOOLS")"
if [ "$LIST_ONLY" = 1 ]; then
  if [ -n "$LEFT_OUT" ]; then echo "Left out: $LEFT_OUT"; else echo "Nothing is left out."; fi
  [ -z "$ADDED" ] || echo "Added (off by default): $ADDED"
  [ -z "$OFF_NOW" ] || echo "Off unless you add them: $OFF_NOW (use --with-<name>)"
  exit 0
fi
declare -A WHY
while IFS=$'\t' read -r n w; do WHY[$n]="$w"; done < <(jq -r '.[] | select(.on | not) | [.name, .why] | @tsv' <<<"$TOOLS")
SKIP=",${AGENT_HUB_SKIP:-},$(jq -r '[.[] | select(.on | not) | .name] | join(",")' <<<"$TOOLS"),"

# ---------- log file: a copy of everything this run prints (colours removed) ----------
if [ "$AI_ACCOUNT" = 1 ]; then
  # The operator's run keeps the log: everything printed here goes into it. Sign-in prompts, links
  # and codes go to the terminal only (fds 3 and 4), so they're never in the log.
  if (: </dev/tty >/dev/tty) 2>/dev/null; then exec 3>/dev/tty 4>/dev/tty; HAVE_TTY=1; else exec 3>/dev/null 4>/dev/null; HAVE_TTY=0; fi
  finish_log() { :; }
else
LOG_DIR="$INST_HOME/logs"
mkdir -p "$LOG_DIR"
# keep the 9 most recent older logs (plus this one)
ls -1t "$LOG_DIR"/install-*.log 2>/dev/null | tail -n +10 | while IFS= read -r old; do rm -f "$old"; done
LOG_FILE="$LOG_DIR/install-$(date +%Y%m%d-%H%M%S).log"
exec 3>&1 4>&2 # the screen, for sign-in prompts that must talk to you directly
exec > >(tee >(sed -u 's/\x1b\[[0-9;]*m//g' >>"$LOG_FILE")) 2>&1
echo "Agent Hub installer log: $(date '+%Y-%m-%d %H:%M:%S'), $(. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME" || uname -sr), bash $BASH_VERSION, options: ${*:-none}"
finish_log() {
  echo
  note "A copy of everything above is saved in: $LOG_FILE"
  note "To share it, upload that file."
  exec 1>&3 2>&4
  sleep 0.5 # let the log catch up
}
fi
# ======================= run =======================

if [ "$(id -u)" -eq 0 ] && [ "${AGENT_HUB_ALLOW_ROOT:-0}" != 1 ]; then
  echo "Run this as yourself, not with sudo. It asks for your password when it needs it." >&2
  exit 1
fi

if [ "$AI_SIGNINS" = 1 ]; then
  printf '%sAgent Hub: sign-ins for the AI account %s (on your screen only, never in the log)%s\n' "$B" "$(id -un)" "$N"
elif [ "$AI_ACCOUNT" = 1 ]; then
  printf '%sAgent Hub: the AIs for the AI account %s (installed as %s, in %s)%s\n' "$B" "$(id -un)" "$(id -un)" "$HOME" "$N"
else
printf '%sAgent Hub: install or update everything (Linux)%s\n' "$B" "$N"
note "Firebase project: $PROJECT_ID    Agent Hub folder: $INSTALL_DIR"
[ -z "$LEFT_OUT" ] || note "Leaving out (your choice, remembered): $LEFT_OUT. To include one again: --with-<name>"
[ -z "$OFF_NOW" ] || note "Off unless you add them: $OFF_NOW (use --with-<name>)"
note "See and change your tools any time:  hub tools"
[ "$SERVER" != 1 ] || note "Server setup is on (--server): it sets up the AI account '$AI_USER' for AI jobs to run as. Turn it off with --no-server."
fi
if [ -n "$SUDO" ] && { [ "$PM" != none ] || [ "$SERVER" = 1 ]; }; then
  note "Some steps install system packages, so you'll be asked for your password."
  sudo -v || { echo "Can't continue without your password for the system packages." >&2; exit 1; }
fi

# --server: Agent Hub's folder is checked before anything runs from it (git, npm, hub), since an
# existing AI account may already be running jobs.
if [ "$SERVER" = 1 ]; then
  OP_USER="$(id -un)" OP_GROUP="$(id -gn)" SRV_ROOT=/srv/agent-hub
  if ! { { ! id "$AI_USER" >/dev/null 2>&1 || { ai_account_ok && ai_works; }; } && install_dir_safe; }; then
    warn "Stopping before anything runs from Agent Hub's folder ($INSTALL_DIR). Fix what's above, then run this again."
    finish_log
    exit 1
  fi
fi

# One step per tool, in the tool list's order. (fd 9, so sign-in prompts still read your keyboard.)
while IFS= read -r -u 9 TOOL_JSON; do
  name="$(jq -r .name <<<"$TOOL_JSON")"
  stage="$(jq -r '.stage // empty' <<<"$TOOL_JSON")"
  if [ "$stage" = signin ] && [ "$SKIP_LOGIN" = 1 ]; then record "$name" skipped "AGENT_HUB_SKIP_LOGIN=1"; continue; fi
  # Steps that need a tool you left out (and don't have) are skipped rather than failed.
  missing_need=""
  while IFS=$'\t' read -r nt nc; do
    [ -n "$nt" ] || continue
    if skipped "$nt" && ! have "$nc"; then missing_need="$nt"; break; fi
  done < <(jq -r '(.needs // [])[] | [.tool, .command] | @tsv' <<<"$TOOL_JSON")
  if [ -n "$missing_need" ] && ! skipped "$name"; then record "$name" skipped "needs $missing_need (left out)"; continue; fi
  fn="t_${name//-/_}"
  if [ "$(jq -r '.linux.builtin // false' <<<"$TOOL_JSON")" = true ] && [ "$(jq -r '.custom // false' <<<"$TOOL_JSON")" != true ]; then
    declare -F "$fn" >/dev/null || { record "$name" FAILED "this installer has no code for it (update Agent Hub)"; FAILED=$((FAILED + 1)); continue; }
  else
    fn=install_generic
  fi
  vfn="v_${name//-/_}"
  cmd="$(jq -r '.command // empty' <<<"$TOOL_JSON")"
  vargs="$(jq -r '(.versionArgs // ["--version"]) | join(" ")' <<<"$TOOL_JSON")"
  if declare -F "$vfn" >/dev/null; then vcmd="$vfn"; elif [ -n "$cmd" ]; then vcmd="$cmd $vargs"; else vcmd=""; fi
  run_tool "$name" "$fn" "$vcmd"
done 9< <(jq -c '.[]' <<<"$TOOLS")

print_results() {
  local r name status detail col
  for r in ${RESULTS[@]+"${RESULTS[@]}"}; do
    IFS='|' read -r name status detail <<<"$r"
    case "$status" in OK) col=$G ;; FAILED) col=$R ;; *) col=$Y ;; esac
    printf '  %-18s %s%-8s%s %s\n' "$name" "$col" "$status" "$N" "$detail"
  done
}
# --ai-account: this account's summary (its AIs); --ai-account-signins: the sign-ins, then their summary.
# The operator's run carries on from here.
if [ "$AI_ACCOUNT" = 1 ]; then
  if [ "$AI_SIGNINS" = 1 ]; then
    ai_account_signins
    section "Sign-ins for the AI account ($(id -un))"
  else
    section "Summary for the AI account ($(id -un))"
  fi
  print_results
  [ "$FAILED" -eq 0 ] || exit 1
  exit 0
fi

# ---------- server setup (--server) ----------
# Settings from your environment that say where hub and the AI CLIs find their sign-ins and config
# (file and folder locations, project names; never secrets, since unit files are readable by anyone).
# Each one that is set when the installer runs is passed to both services, so they use the same
# database sign-in and config as your own hub commands.
# Kept in step with RUNNER_ENV in src/delegate.js by a unit test. Left out on purpose: proxy URLs
# (they can hold a password), SSH_AUTH_SOCK and XDG_RUNTIME_DIR (they belong to one login session).
SERVER_ENV_VARS="HUB_CREDENTIALS HUB_PROJECT_ID HUB_DEFAULT_PROJECT GOOGLE_APPLICATION_CREDENTIALS GOOGLE_CLOUD_PROJECT CLOUDSDK_CONFIG GH_CONFIG_DIR XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME TMPDIR GIT_CONFIG_GLOBAL CLAUDE_CONFIG_DIR CODEX_HOME GEMINI_CLI_HOME ANTIGRAVITY_HOME GROK_HOME"
# Also the hub behaviour settings you may have set (for example HUB_GITHUB=off), so the services
# behave like a daemon you start by hand. Named one by one, never HUB_* as a whole: a variable
# could hold a secret, and some (HUB_PROJECT, HUB_AGENT, HUB_NO_DISPATCH) mean something only
# for one command or inside one AI job.
SERVER_ENV_HUB="HUB_GITHUB HUB_STALE_HOURS HUB_CODEX_NETWORK HUB_PUBLIC_URL HUB_DEBUG"
server_env() {
  local n v out=""
  for n in $SERVER_ENV_VARS FIRESTORE_EMULATOR_HOST $SERVER_ENV_HUB; do
    v="${!n:-}"
    [ -n "$v" ] || continue
    case "$v" in *$'\n'*) warn "$n has a line break, so it can't go in a service file; the services won't see it."; continue ;; esac
    v="${v//\\/\\\\}"; v="${v//\"/\\\"}"; v="${v//%/%%}" # systemd quoting: \ " and % specifiers
    out+="Environment=\"$n=$v\""$'\n'
  done
  printf '%s' "$out"
}
# PATH for the server services: Node, then every folder in your own PATH (including where the AI
# CLIs installed themselves, such as ~/.local/bin and ~/.grok/bin, and the ones the installer just
# added), then the system folders. The daemon finds each AI's command on this PATH.
server_path() {
  local out d
  out="$(dirname "${OP_NODE:-/usr/local/bin/node}")"
  local IFS=:
  for d in $PATH "$HOME/.local/bin" /usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin; do
    case "$d" in /*) ;; *) continue ;; esac
    [ -d "$d" ] || continue
    case ":$out:" in *":$d:"*) ;; *) out="$out:$d" ;; esac
  done
  printf '%s' "$out"
}
SRV_DONE=","
run_server_step() { # $1 = name, $2 = function, $3 = steps it needs (comma-separated)
  local n before="$FAILED"
  for n in ${3//,/ }; do
    case "$SRV_DONE" in *",$n,"*) ;; *) record "$1" skipped "needs $n"; return 0 ;; esac
  done
  run_tool "$1" "$2"
  if [ "$FAILED" = "$before" ] && ! skipped "$1"; then SRV_DONE="$SRV_DONE$1,"; fi
}
if [ "$SERVER" = 1 ]; then
  load_nvm; hash -r
  OP_USER="$(id -un)" OP_GROUP="$(id -gn)" OP_NODE="$(command -v node || true)"
  OP_ENV="$(server_env)"
  SRV_ROOT=/srv/agent-hub SHARE_DIR=/srv/agent-hub/share PROJECTS_DIR=/srv/agent-hub/projects SRV_CHANGED=""
  if [ -z "$OP_NODE" ] || [ ! -f "$INSTALL_DIR/bin/hub.js" ]; then
    for n in ai-account server-folders server-node server-hub ai-tools switch-jobs server-services; do record "$n" skipped "needs node and hub (your own)"; done
  else
    run_server_step ai-account s_ai_account ""
    run_server_step server-folders s_folders ai-account
    run_server_step server-node s_system_node ""
    run_server_step server-hub s_system_hub ai-account,server-folders,server-node
    run_server_step ai-tools s_ai_tools ai-account,server-hub
    run_server_step switch-jobs s_switch_jobs ai-account,server-folders,server-hub
    run_server_step server-services s_services server-folders,server-hub
  fi
fi

# ---------- summary ----------
if [ "$SERVER" = 1 ] && [ -n "${OP_NODE:-}" ] && [ -n "${PROJECTS_DIR:-}" ] && [[ "$SRV_DONE" == *,ai-account,* ]]; then
  unmoved="$(server_unmoved_projects)"
  if [ -n "$unmoved" ]; then
    section "Project folders the AI account can't reach yet"
    note "AI jobs only work in folders under $PROJECTS_DIR. Move each one with the command shown (run it yourself):"
    own="$(realpath -m "$INSTALL_DIR")"
    while IFS=$'\t' read -r p f; do
      if [ "$(realpath -m "$f")" = "$own" ]; then
        printf '    %s (now %s): that is the copy of Agent Hub that runs hub here, so it stays put. Clone a separate copy for AI work:  git clone <its GitHub address> %s/%s\n' "$p" "$f" "$PROJECTS_DIR" "$(basename "$f")"
      else
        printf '    %s (now %s):  hub project move %s %s/%s\n' "$p" "$f" "$p" "$PROJECTS_DIR" "$(basename "$f")"
      fi
    done <<<"$unmoved"
  fi
fi
section "Summary"
print_results
echo
if [ "$FAILED" -gt 0 ]; then
  warn "$FAILED item(s) failed. Fix what the messages above say, then run this again; it only redoes what's needed."
else
  printf '%sAll done.%s\n' "$G$B" "$N"
fi
if have hub && { [ "$SERVER" != 1 ] || [[ "$SRV_DONE" == *,ai-account,* ]]; }; then
  section "What's left to do on this computer (hub doctor)"
  (cd / && hub doctor) || true
  echo
fi
note "Open a NEW terminal so it finds all the new commands."
note "Sign in to each AI app: see  hub help signin.  Check everything any time:  hub doctor"
note "Reviews in Claude Code: /codex:review (run /codex:setup once first), /grok-build:review,"
note "and /second-opinion:second-opinion for Codex or Antigravity."
note "Planning with Conductor (Claude Code or Antigravity): /conductor:conductor-setup once per project."
note "To turn the hub on for a project, run this in the project's folder:  hub setup-project"
finish_log
if [ "$STRICT" = 1 ] && [ "$FAILED" -gt 0 ]; then exit 1; fi
exit 0
