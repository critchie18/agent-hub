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
#   names: system gh gcloud node uv claude codex grok antigravity muse
#          claude-plugins agy-plugins hub agent-setup signin github-signin
#          ("agy" and "gemini" also mean antigravity)
#
# Tools: git, curl, jq, tar, unzip, Python 3 + pip, GitHub CLI, Google Cloud CLI,
#        Node.js (LTS, via nvm), uv, Claude Code, OpenAI Codex, Grok Build,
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

Names: system gh gcloud node uv claude codex grok antigravity muse
       claude-plugins agy-plugins hub agent-setup signin github-signin
       ("agy" and "gemini" also mean antigravity)

Example: leave out Muse and Grok, using the default project:
  bash <(curl -fsSL https://raw.githubusercontent.com/critchie18/agent-hub/main/install.sh) --no-muse --no-grok
HELP
}

PROJECT_ID="agent-hub-rsc"
VALID_NAMES="system gh gcloud node uv claude codex grok antigravity muse claude-plugins agy-plugins hub agent-setup signin github-signin"
canon_name() { case "$1" in agy | gemini) echo antigravity ;; claude-code) echo claude ;; *) echo "$1" ;; esac; }
check_name() {
  case " $VALID_NAMES " in *" $1 "*) return 0 ;; esac
  echo "Unknown tool name: '$1'." >&2
  echo "Valid names: $VALID_NAMES" >&2
  exit 2
}
# Your --no-... choices are remembered here, so later update runs leave the same tools out.
SKIP_FILE="${AGENT_HUB_HOME:-$HOME/.agent-hub}/installer-skip"
NO=() WITH=() LIST_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --no-*) n="$(canon_name "${arg#--no-}")"; check_name "$n"; NO+=("$n") ;;
    --with-*) n="$(canon_name "${arg#--with-}")"; check_name "$n"; WITH+=("$n") ;;
    --skip=*) IFS=',' read -ra parts <<<"${arg#--skip=}"; for n in "${parts[@]}"; do n="$(canon_name "$n")"; check_name "$n"; NO+=("$n"); done ;;
    --list-skipped) LIST_ONLY=1 ;;
    -h | --help) print_help; exit 0 ;;
    -*) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
    *) PROJECT_ID="$arg" ;;
  esac
done
# Remembered choices, plus this run's --no-..., minus this run's --with-...
REMEMBERED=()
if [ -f "$SKIP_FILE" ]; then while IFS= read -r n; do [ -n "$n" ] && REMEMBERED+=("$n"); done <"$SKIP_FILE"; fi
CHOSEN=()
for n in ${REMEMBERED[@]+"${REMEMBERED[@]}"} ${NO[@]+"${NO[@]}"}; do
  keep=1
  for w in ${WITH[@]+"${WITH[@]}"}; do [ "$n" = "$w" ] && keep=0; done
  for c in ${CHOSEN[@]+"${CHOSEN[@]}"}; do [ "$n" = "$c" ] && keep=0; done
  [ $keep = 1 ] && CHOSEN+=("$n")
done
if [ "${#NO[@]}" -gt 0 ] || [ "${#WITH[@]}" -gt 0 ]; then
  mkdir -p "$(dirname "$SKIP_FILE")"
  printf '%s\n' ${CHOSEN[@]+"${CHOSEN[@]}"} >"$SKIP_FILE"
fi
if [ "$LIST_ONLY" = 1 ]; then
  if [ "${#CHOSEN[@]}" -gt 0 ]; then echo "Left out: ${CHOSEN[*]}"; else echo "Nothing is left out; everything is installed and updated."; fi
  exit 0
fi
SKIP=",${AGENT_HUB_SKIP:-},$(IFS=,; echo "${CHOSEN[*]+"${CHOSEN[*]}"}"),"
REPO_URL="https://github.com/critchie18/agent-hub.git"
INSTALL_DIR="${AGENT_HUB_DIR:-$HOME/agent-hub}"
SKIP_LOGIN="${AGENT_HUB_SKIP_LOGIN:-0}" # 1 = no Google sign-in (automated tests)
STRICT="${AGENT_HUB_STRICT:-0}"         # 1 = exit with an error if anything failed (tests)
NVM_VERSION="v0.40.3"

# ---------- output helpers ----------
if [ -t 1 ]; then B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'; else B=; G=; Y=; R=; N=; fi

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
  if skipped "$name"; then record "$name" skipped "left out"; return 0; fi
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

if [ "$(id -u)" -eq 0 ] && [ "${AGENT_HUB_ALLOW_ROOT:-0}" != 1 ]; then
  echo "Run this as yourself, not with sudo. It asks for your password when it needs it." >&2
  exit 1
fi
SUDO=""
[ "$(id -u)" -ne 0 ] && SUDO="sudo"

if have apt-get; then PM=apt
elif have dnf; then PM=dnf
else PM=none
fi

pm_update() { if [ "$PM" = apt ]; then $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -y -q; fi; }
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
  if [ ! -s "$NVM_DIR/nvm.sh" ] && [ "$(node_major)" -ge 20 ]; then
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
  if [ $rc -ne 0 ] || [ "$(node_major)" -lt 20 ]; then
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

t_claude() { fetch_and_run https://claude.ai/install.sh && find_cmd claude; }
t_codex() {
  npm_global @openai/codex@latest && find_cmd codex || return 1
  local copies
  copies="$(type -ap codex | awk '!seen[$0]++')"
  if [ "$(printf '%s\n' "$copies" | grep -c .)" -gt 1 ]; then
    warn "There is more than one copy of Codex; the one that runs is $(printf '%s\n' "$copies" | head -1)."
    note "The up-to-date copy is in $(npm_global_prefix)/bin. If the version shown is older, remove the other copy."
  fi
}
t_grok() { fetch_and_run https://x.ai/cli/install.sh && find_cmd grok; }
t_antigravity() { fetch_and_run https://antigravity.google/cli/install.sh && find_cmd agy; }
t_muse() { fetch_and_run https://dev.meta.ai/install.sh && find_cmd muse; }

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
t_plugins() {
  have claude || { warn "Needs Claude Code first."; return 1; }
  local entry src mkt id rc=0
  for entry in "${CC_PLUGINS[@]}"; do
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
plugins_installed() {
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
agy_plugins_installed() { agy plugins list </dev/null 2>/dev/null | grep -i conductor | head -1 | tr -s ' '; }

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

t_github() { # sign in to GitHub once so the AIs can push your work; set git's name/email if missing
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

# ======================= run =======================

printf '%sAgent Hub: install or update everything (Linux)%s\n' "$B" "$N"
note "Firebase project: $PROJECT_ID    Agent Hub folder: $INSTALL_DIR"
if [ "${#CHOSEN[@]}" -gt 0 ]; then
  note "Leaving out (your choice, remembered): ${CHOSEN[*]}. To include one again: --with-<name>"
fi
if [ -n "$SUDO" ] && [ "$PM" != none ]; then
  note "Some steps install system packages, so you'll be asked for your password."
  sudo -v || { echo "Can't continue without your password for the system packages." >&2; exit 1; }
fi

# System packages first (these use sudo)
run_tool system t_system "git --version"
run_tool gh t_gh "gh --version"
run_tool gcloud t_gcloud "gcloud --version"
# Everything else installs just for you
run_tool node t_node "node --version"
run_tool uv t_uv "uv --version"
run_tool claude t_claude "claude --version"
run_tool codex t_codex "codex --version"
run_tool grok t_grok "grok --version"
run_tool antigravity t_antigravity "agy --version"
run_tool muse t_muse "muse --version"
# Steps that need a tool you left out (and don't have) are skipped rather than failed.
needs() { # $1 = step, $2 = tool it needs, $3 = command that tool provides
  if skipped "$2" && ! have "$3"; then record "$1" skipped "needs $2 (left out)"; return 1; fi
}
needs claude-plugins claude claude && run_tool claude-plugins t_plugins plugins_installed
needs agy-plugins antigravity agy && run_tool agy-plugins t_agy_plugins agy_plugins_installed
run_tool hub t_hub "command -v hub"
needs agent-setup hub hub && run_tool agent-setup t_agent_setup
if [ "$SKIP_LOGIN" = 1 ]; then
  record signin skipped "AGENT_HUB_SKIP_LOGIN=1"
  record github-signin skipped "AGENT_HUB_SKIP_LOGIN=1"
else
  needs signin hub hub && needs signin gcloud gcloud && run_tool signin t_signin
  needs github-signin gh gh && run_tool github-signin t_github "gh api user --jq .login"
fi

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
