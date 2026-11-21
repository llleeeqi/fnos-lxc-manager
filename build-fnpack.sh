#!/bin/bash
# Compatibility entry point. The package uses the standard fnOS tar layout.
set -euo pipefail
exec bash "$(dirname "$0")/build.sh" "$@"
