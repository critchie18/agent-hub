#!/usr/bin/env bash
# Agent Hub installer for Linux (Ubuntu, Debian, Fedora and similar).
#
#   bash <(curl -fsSL https://raw.githubusercontent.com/critchie18/agent-hub/main/install.sh) my-project-id
#   bash install.sh my-project-id   # if you downloaded the file
#
# (Default project: agent-hub-rsc.)
#
# Safe to run again: it skips whatever is already done.
# It asks for your password (sudo) only to install system packages.

set -euo pipefail

PROJECT_ID="${1:-agent-hub-rsc}"
REPO_URL="https://github.com/critchie18/agent-hub.git"
INSTALL_DIR="${AGENT_HUB_DIR:-$HOME/agent-hub}"
SKIP_LOGIN="${AGENT_HUB_SKIP_LOGIN:-0}" # 1 = stop before the Google sign-in (used by automated tests)
NVM_VERSION="v0.40.3"

# ---------- helpers ----------
if [ -t 1 ]; then B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'; else B=; G=; Y=; R=; N=; fi
STEP=0
step() { STEP=$((STEP + 1)); printf '\n%s== %s. %s ==%s\n' "$B" "$STEP" "$1" "$N"; }
ok() { printf '%s  ✓ %s%s\n' "$G" "$1" "$N"; }
note() { printf '  %s\n' "$1"; }
warn() { printf '%s  ! %s%s\n' "$Y" "$1" "$N"; }
die() { printf '\n%s  ✗ %s%s\n\n' "$R" "$1" "$N" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
trap 'die "Something went wrong on the line above (step $STEP). Nothing is broken; fix the problem shown and run the script again."' ERR

if [ "$(id -u)" -eq 0 ] && [ "${AGENT_HUB_ALLOW_ROOT:-0}" != 1 ]; then
  die "Run this as yourself, not with sudo:  bash install.sh
     It will ask for your password when it needs to install something."
fi
SUDO=""
[ "$(id -u)" -ne 0 ] && SUDO="sudo"

if have apt-get; then PM=apt
elif have dnf; then PM=dnf
else PM=none
fi

APT_UPDATED=0
pkg_install() {
  case "$PM" in
    apt)
      if [ "$APT_UPDATED" = 0 ]; then $SUDO apt-get update -y; APT_UPDATED=1; fi
      $SUDO apt-get install -y "$@"
      ;;
    dnf) $SUDO dnf install -y "$@" ;;
    *) die "I can't install '$*' automatically on this kind of Linux. Please install it yourself, then run this script again." ;;
  esac
}

load_nvm() {
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$NVM_DIR/nvm.sh" ]; then
    set +eu # nvm's own scripts don't support strict mode
    # shellcheck disable=SC1091
    . "$NVM_DIR/nvm.sh"
    set -eu
  fi
}
# npm's global folder (falls back to the folder Node itself lives in, which is npm's default)
npm_global_prefix() {
  local p
  p="$(npm prefix -g 2>/dev/null || true)"
  if [ -z "$p" ] || [ ! -d "$p" ]; then p="$(node -p "require('path').resolve(process.execPath, '..', '..')")"; fi
  printf '%s' "$p"
}
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

add_to_path_files() { # $1 = directory to add to PATH for future terminals
  local line="export PATH=\"$1:\$PATH\""
  for f in "$HOME/.bashrc" "$HOME/.profile" "$HOME/.zshrc"; do
    if [ -f "$f" ] || [ "$f" = "$HOME/.bashrc" ]; then
      grep -qsF "$line" "$f" || printf '\n# Added by the Agent Hub installer\n%s\n' "$line" >>"$f"
    fi
  done
}

printf '%sAgent Hub installer%s  (Firebase project: %s)\n' "$B" "$N" "$PROJECT_ID"

# ---------- 1. basic tools ----------
step "Basic tools (curl, git, tar)"
missing=()
for c in curl git tar; do have "$c" || missing+=("$c"); done
if [ "${#missing[@]}" -gt 0 ]; then
  note "Installing: ${missing[*]}"
  pkg_install "${missing[@]}" ca-certificates
fi
ok "curl, git and tar are installed"

# ---------- 2. Node.js ----------
step "Node.js 20 or newer"
load_nvm
if [ "$(node_major)" -lt 20 ]; then
  if have node; then note "Your Node.js is $(node --version), which is too old. Installing a newer one just for you (no sudo)."
  else note "Installing Node.js just for you (no sudo)."; fi
  # Recent Node.js builds need libatomic, which minimal systems may lack.
  libs="$(ldconfig -p 2>/dev/null || /sbin/ldconfig -p 2>/dev/null || true)"
  if [[ "$libs" != *libatomic.so.1* ]]; then
    note "Installing libatomic, a small system library Node.js needs."
    case "$PM" in
      apt) pkg_install libatomic1 ;;
      dnf) pkg_install libatomic ;;
    esac
  fi
  if [ ! -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
    touch "$HOME/.bashrc" # nvm adds itself here so new terminals find Node
    curl -fsSL "https://raw.githubusercontent.com/nvm-sh/nvm/$NVM_VERSION/install.sh" | bash
  fi
  load_nvm
  set +eu
  nvm install --lts && nvm alias default 'lts/*' >/dev/null
  set -eu
  hash -r
fi
if [ "$(node_major)" -lt 20 ]; then
  note "Details: node is '$(command -v node || echo missing)'; it says: $(node --version 2>&1 | head -3 || true)"
  die "Node.js 20+ still isn't available. Close this terminal, open a new one, and run the script again."
fi
ok "Node.js $(node --version)"

# ---------- 3. Google Cloud CLI ----------
step "Google Cloud CLI (gcloud)"
if ! have gcloud; then
  note "Installing the Google Cloud CLI from Google's official package source."
  case "$PM" in
    apt)
      pkg_install apt-transport-https ca-certificates gnupg
      curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg | $SUDO gpg --dearmor --yes -o /usr/share/keyrings/cloud.google.gpg
      echo "deb [signed-by=/usr/share/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main" |
        $SUDO tee /etc/apt/sources.list.d/google-cloud-sdk.list >/dev/null
      APT_UPDATED=0
      pkg_install google-cloud-cli
      ;;
    dnf)
      $SUDO tee /etc/yum.repos.d/google-cloud-sdk.repo >/dev/null <<EOF
[google-cloud-cli]
name=Google Cloud CLI
baseurl=https://packages.cloud.google.com/yum/repos/cloud-sdk-el9-$(uname -m)
enabled=1
gpgcheck=1
repo_gpgcheck=0
gpgkey=https://packages.cloud.google.com/yum/doc/rpm-package-key.gpg
EOF
      pkg_install libxcrypt-compat google-cloud-cli || pkg_install google-cloud-cli
      ;;
    *) die "Please install the Google Cloud CLI yourself (https://cloud.google.com/sdk/docs/install), then run this script again." ;;
  esac
  hash -r
fi
have gcloud || die "gcloud isn't available. Close this terminal, open a new one, and run the script again."
ok "Google Cloud CLI installed"

# ---------- 4. Agent Hub code ----------
step "Download Agent Hub into $INSTALL_DIR"
if [ -d "$INSTALL_DIR/.git" ]; then
  if git -C "$INSTALL_DIR" pull --ff-only -q 2>/dev/null; then ok "Already downloaded; updated to the latest version"
  else warn "Already downloaded (couldn't check for updates; that's fine)"; fi
elif GIT_TERMINAL_PROMPT=0 git clone -q "$REPO_URL" "$INSTALL_DIR" 2>/dev/null; then
  ok "Downloaded"
else
  note "Couldn't download anonymously (is the repository private?). Signing in to GitHub once."
  if ! have gh; then
    note "Installing GitHub's sign-in tool (gh)."
    case "$PM" in
      apt)
        $SUDO mkdir -p -m 755 /etc/apt/keyrings
        curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | $SUDO tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null
        $SUDO chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
        echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" |
          $SUDO tee /etc/apt/sources.list.d/github-cli.list >/dev/null
        APT_UPDATED=0
        pkg_install gh
        ;;
      dnf) pkg_install gh ;;
      *) die "Please install GitHub CLI (https://cli.github.com), run 'gh auth login', then run this script again." ;;
    esac
  fi
  if ! gh auth status >/dev/null 2>&1; then
    note "Follow the prompts: it shows a one-time code and opens GitHub in your browser."
    note "(No browser on this computer? Open https://github.com/login/device on your phone or PC and type the code.)"
    gh auth login --hostname github.com --git-protocol https --web
  fi
  gh auth setup-git
  git clone -q "$REPO_URL" "$INSTALL_DIR"
  ok "Downloaded"
fi

# ---------- 5. Install the hub command ----------
step "Install the hub command"
cd "$INSTALL_DIR"
npm install --no-audit --no-fund --no-update-notifier --loglevel=error
prefix="$(npm_global_prefix)"
if [ ! -w "$prefix" ] || { [ -d "$prefix/lib/node_modules" ] && [ ! -w "$prefix/lib/node_modules" ]; }; then
  note "Setting npm to install commands in your own folder (~/.local), so no sudo is needed."
  npm config set prefix "$HOME/.local"
  add_to_path_files "$HOME/.local/bin"
  export PATH="$HOME/.local/bin:$PATH"
fi
npm install -g . --no-audit --no-fund --no-update-notifier --loglevel=error
hash -r
bin_dir="$(npm_global_prefix)/bin"
if ! have hub && [ -x "$bin_dir/hub" ]; then
  note "Adding $bin_dir to your PATH so the hub command can be found."
  add_to_path_files "$bin_dir"
  export PATH="$bin_dir:$PATH"
  hash -r
fi
have hub || die "The hub command was installed but can't be found. Open a new terminal and run the script again."
ok "hub is installed ($(command -v hub))"

if [ "$SKIP_LOGIN" = 1 ]; then
  ok "Stopping before the Google sign-in (AGENT_HUB_SKIP_LOGIN=1)"
  exit 0
fi

# ---------- 6. Sign in to Google ----------
step "Sign in to Google"
ADC="${GOOGLE_APPLICATION_CREDENTIALS:-${CLOUDSDK_CONFIG:-$HOME/.config/gcloud}/application_default_credentials.json}"
if [ -s "$ADC" ]; then
  ok "Already signed in"
else
  note "Sign in with the SAME Google account that owns the Firebase project, then click Allow."
  flags=()
  if [ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    flags=(--no-browser)
    note "This computer has no screen, so gcloud will print a command to run on a computer that has"
    note "a browser and gcloud (for example your Windows PC), and ask you to paste back what it prints."
  fi
  gcloud auth application-default login ${flags[@]+"${flags[@]}"}
fi
if grep -qs "\"quota_project_id\": *\"$PROJECT_ID\"" "$ADC"; then
  ok "Project $PROJECT_ID already set"
else
  gcloud auth application-default set-quota-project "$PROJECT_ID"
  ok "Project $PROJECT_ID set"
fi

# ---------- 7. Connect ----------
step "Connect to the database"
trap - ERR
if ! hub init "$PROJECT_ID"; then
  die "Couldn't connect. The message above says what to fix; then run the script again."
fi

printf '\n%sDone! This computer is connected to Agent Hub.%s\n\n' "$G$B" "$N"
note "Check it's the same database as your other computers (you should see your Test task):"
note "    hub tasks --done --project test"
note "Turn it on for a project: open a terminal in the project's folder and run:"
note "    hub setup-project"
note "Open a NEW terminal first if 'hub' or 'node' isn't found."
