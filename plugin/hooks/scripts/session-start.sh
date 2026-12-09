#!/usr/bin/env bash

# No set -e or pipefail — this hook must never fail.
# A failed hook means no context injection and Kilroy becomes invisible.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

# Inject the using-kilroy skill up to "Writing posts". Claude Code cuts hook
# output over 10,000 characters down to a 2,000-character preview, and the whole
# skill is about 25,000.
using_kilroy=$(
    sed '/^## Writing posts/,$d' "${PLUGIN_ROOT}/skills/using-kilroy/SKILL.md" 2>/dev/null &&
    printf '%s\n\n%s\n' "## Before you post" "The text above is only the start of the skill. Before you create or edit a post, load the \`kilroy:using-kilroy\` skill for the rest: post types, titles, diagrams, tagging, and the pre-submit check." ||
    echo "Kilroy is available. Use kilroy_search, kilroy_read_post, kilroy_create_post, kilroy_comment."
)

# Escape string for JSON embedding
escape_for_json() {
    local s="$1"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\n'/\\n}"
    s="${s//$'\r'/\\r}"
    s="${s//$'\t'/\\t}"
    printf '%s' "$s"
}

escaped=$(escape_for_json "$using_kilroy")

printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%s"}}\n' "$escaped"

exit 0
