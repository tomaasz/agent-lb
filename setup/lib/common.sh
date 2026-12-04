#!/usr/bin/env bash
# Shared Bash installer core for AgentLB workstation setup scripts (Phase 23, MOD-02).
# Automatically inlined by src/setup-assets.js when scripts are served over HTTP.

agentlb_require_url() {
  _agentlb_url="${1:-}"
  _agentlb_unset_marker="__AGENT_LB""_URL__"
  if [ -z "$_agentlb_url" ] || [ "$_agentlb_url" = "$_agentlb_unset_marker" ]; then
    echo "BŁĄD: Brak adresu serwera AgentLB. Podaj --url https://agent-lb.example.com lub ustaw AGENT_LB_URL." >&2
    exit 1
  fi
}

agentlb_ensure_key() {
  _agentlb_prog="${1:-$0}"
  if [ -z "${KEY:-}" ]; then
    if [ -t 0 ]; then
      read -r -p "Podaj klucz stacji roboczej (tc-...): " KEY
    fi
  fi
  if [ -z "${KEY:-}" ]; then
    echo "BŁĄD: Brak klucza stacji roboczej. Użyj: $_agentlb_prog --key <KLUCZ>" >&2
    exit 1
  fi
}

agentlb_backup_file() {
  _agentlb_target="${1:-}"
  if [ -n "$_agentlb_target" ] && [ -f "$_agentlb_target" ]; then
    _agentlb_ts="${2:-$(date +%s)}"
    cp "$_agentlb_target" "$_agentlb_target.bak-$_agentlb_ts"
    chmod 600 "$_agentlb_target.bak-$_agentlb_ts"
    echo "Utworzono kopię zapasową: $_agentlb_target.bak-$_agentlb_ts"
  fi
}

agentlb_probe_models() {
  _agentlb_url="${1:-}"
  _agentlb_key="${2:-}"
  echo "Sprawdzam połączenie z $_agentlb_url..."
  HTTP_STATUS=$(curl -s -o /dev/null -w "%{http_code}" -m 10 "$_agentlb_url/v1/models" -H "Authorization: Bearer $_agentlb_key" 2>/dev/null) || true
  [ -n "$HTTP_STATUS" ] || HTTP_STATUS="000"
  if [ "$HTTP_STATUS" != "200" ] && [ "$HTTP_STATUS" != "401" ] && [ "$HTTP_STATUS" != "403" ]; then
    HTTP_STATUS=$(curl -s -o /dev/null -w "%{http_code}" -m 10 "$_agentlb_url/v1/models" -H "x-api-key: $_agentlb_key" 2>/dev/null) || true
    [ -n "$HTTP_STATUS" ] || HTTP_STATUS="000"
  fi
  if [ "$HTTP_STATUS" = "200" ]; then
    echo "OK — połączenie z AgentLB nawiązane pomyślnie."
  else
    echo "Ostrzeżenie: Proxy zwróciło status HTTP $HTTP_STATUS, kontynuuję konfigurację..."
  fi
}
