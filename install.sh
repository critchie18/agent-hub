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
  --help            this help

Names: every tool in the tool list. See them, with what's on and off, using  hub tools
       (or tools.json in the Agent Hub folder). Off by default: docker, glab, psql.
Your choices are saved in ~/.agent-hub/tools.json (change them any time with  hub tools on/off).

Example: leave out Muse and Grok, using the default project:
  bash <(curl -fsSL https://raw.githubusercontent.com/critchie18/agent-hub/main/install.sh) --no-muse --no-grok
HELP
}

PROJECT_ID="agent-hub-rsc"
NO=() WITH=() LIST_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --no-*) NO+=("${arg#--no-}") ;;
    --with-*) WITH+=("${arg#--with-}") ;;
    --skip=*) IFS=',' read -ra parts <<<"${arg#--skip=}"; NO+=("${parts[@]}") ;;
    --list-skipped) LIST_ONLY=1 ;;
    -h | --help) print_help; exit 0 ;;
    -*) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
    *) PROJECT_ID="$arg" ;;
  esac
done
REPO_URL="https://github.com/critchie18/agent-hub.git"
INSTALL_DIR="${AGENT_HUB_DIR:-$HOME/agent-hub}"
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
    warn "There is more than one copy of Codex; the one that runs is $(printf '%s\n' "$copies" | head -1)."
    note "The up-to-date copy is in $(npm_global_prefix)/bin. If the version shown is older, remove the other copy."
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
  hub setup-agents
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
  hub init "$PROJECT_ID"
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

# ======================= the tool list and your choices =======================

HUB_HOME="${AGENT_HUB_HOME:-$HOME/.agent-hub}"
USER_FILE="$HUB_HOME/tools.json"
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
if [ -n "${AGENT_HUB_CATALOG:-}" ]; then
  CATALOG="$(cat "$AGENT_HUB_CATALOG")"
elif [ -n "${AGENT_HUB_DIR:-}" ] && [ -f "$AGENT_HUB_DIR/tools.json" ]; then
  CATALOG="$(cat "$AGENT_HUB_DIR/tools.json")" # a specific Agent Hub folder (used by the automated tests)
else
  CATALOG="$(curl -fsSL "$CATALOG_URL" 2>/dev/null)" || CATALOG="$(cat "$INSTALL_DIR/tools.json" 2>/dev/null)"
fi
jq -e '.tools | length > 0' >/dev/null 2>&1 <<<"$CATALOG" || { echo "Couldn't download the tool list ($CATALOG_URL). Check your internet connection and try again." >&2; exit 1; }

# Your choices: convert the older "installer-skip" file the first time
mkdir -p "$HUB_HOME"
if [ ! -f "$USER_FILE" ] && [ -f "$HUB_HOME/installer-skip" ]; then
  jq -n --argjson on "$(grep '^+' "$HUB_HOME/installer-skip" | sed 's/^+//' | jq -R . | jq -cs .)" \
        --argjson off "$(grep -v '^+' "$HUB_HOME/installer-skip" | grep . | jq -R . | jq -cs .)" \
        '{on: $on, off: $off, tools: []}' >"$USER_FILE" && mv "$HUB_HOME/installer-skip" "$HUB_HOME/installer-skip.migrated"
fi
USER_JSON='{"on":[],"off":[],"tools":[]}'
if [ -f "$USER_FILE" ]; then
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
LOG_DIR="${AGENT_HUB_HOME:-$HOME/.agent-hub}/logs"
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
# ======================= run =======================

if [ "$(id -u)" -eq 0 ] && [ "${AGENT_HUB_ALLOW_ROOT:-0}" != 1 ]; then
  echo "Run this as yourself, not with sudo. It asks for your password when it needs it." >&2
  exit 1
fi

printf '%sAgent Hub: install or update everything (Linux)%s\n' "$B" "$N"
note "Firebase project: $PROJECT_ID    Agent Hub folder: $INSTALL_DIR"
[ -z "$LEFT_OUT" ] || note "Leaving out (your choice, remembered): $LEFT_OUT. To include one again: --with-<name>"
[ -z "$OFF_NOW" ] || note "Off unless you add them: $OFF_NOW (use --with-<name>)"
note "See and change your tools any time:  hub tools"
if [ -n "$SUDO" ] && [ "$PM" != none ]; then
  note "Some steps install system packages, so you'll be asked for your password."
  sudo -v || { echo "Can't continue without your password for the system packages." >&2; exit 1; }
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

# ---------- summary ----------
section "Summary"
for r in "${RESULTS[@]}"; do
  IFS='|' read -r name status detail <<<"$r"
  case "$status" in OK) col=$G ;; FAILED) col=$R ;; *) col=$Y ;; esac
  printf '  %-15s %s%-8s%s %s\n' "$name" "$col" "$status" "$N" "$detail"
done
echo
if [ "$FAILED" -gt 0 ]; then
  warn "$FAILED item(s) failed. Fix what the messages above say, then run this again; it only redoes what's needed."
else
  printf '%sAll done.%s\n' "$G$B" "$N"
fi
if have hub; then
  section "What's left to do on this computer (hub doctor)"
  hub doctor || true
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
