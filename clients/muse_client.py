#!/usr/bin/env python3
"""Zero-dependency Python 3 client & CLI for AgentLB Phase 34 Muse Provider.

Intended for `akta-trans` (`gd_exchange_fleet.py`, `routes_muse.py`), `agy`,
Claude Code, and `n8n` automation scripts. Uses only the Python standard library.

Environment variables:
  AGENT_LB_URL       Base URL of AgentLB (default: http://100.87.39.48:3456)
  AGENT_LB_MUSE_KEY  Authorized client API key with allowedProviders: ["muse"]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Optional


class MuseClientError(RuntimeError):
    def __init__(self, status: int, message: str, payload: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(f"HTTP {status}: {message}")
        self.status = status
        self.payload = payload or {}


class MuseClient:
    def __init__(
        self,
        base_url: Optional[str] = None,
        api_key: Optional[str] = None,
        timeout_sec: int = 120,
    ) -> None:
        self.base_url = (base_url or os.environ.get("AGENT_LB_URL") or "http://100.87.39.48:3456").rstrip("/")
        self.api_key = (api_key or os.environ.get("AGENT_LB_MUSE_KEY") or "").strip()
        self.timeout_sec = timeout_sec

    def _request(self, method: str, path: str, body: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        url = f"{self.base_url}{path}"
        headers = {"Accept": "application/json"}
        if self.api_key:
            headers["x-api-key"] = self.api_key
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                payload = json.loads(raw)
            except Exception:
                payload = {"raw": raw[:256]}
            raise MuseClientError(exc.code, payload.get("error") or str(exc.reason), payload) from exc
        except urllib.error.URLError as exc:
            raise MuseClientError(0, f"unreachable: {exc.reason}") from exc

    def status(self) -> Dict[str, Any]:
        """GET /api/muse/accounts"""
        return self._request("GET", "/api/muse/accounts")

    def send(self, prompt: str, *, thread_id: Optional[str] = None, timeout_ms: Optional[int] = None) -> Dict[str, Any]:
        """POST /api/muse/send (auto-selects least-loaded healthy Muse account)."""
        body: Dict[str, Any] = {"prompt": prompt}
        if thread_id:
            body["threadId"] = thread_id
        if timeout_ms is not None:
            body["timeoutMs"] = int(timeout_ms)
        return self._request("POST", "/api/muse/send", body)

    def send_to(
        self,
        name: str,
        prompt: str,
        *,
        thread_id: Optional[str] = None,
        timeout_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        """POST /api/muse/accounts/:name/send"""
        body: Dict[str, Any] = {"prompt": prompt}
        if thread_id:
            body["threadId"] = thread_id
        if timeout_ms is not None:
            body["timeoutMs"] = int(timeout_ms)
        return self._request("POST", f"/api/muse/accounts/{urllib.parse.quote(name, safe='')}/send", body)

    def broadcast(
        self,
        prompt: str,
        *,
        min_delay_ms: Optional[int] = None,
        max_delay_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        """POST /api/muse/broadcast (staggered region-interleaved delivery)."""
        body: Dict[str, Any] = {"prompt": prompt}
        if min_delay_ms is not None:
            body["minDelayMs"] = int(min_delay_ms)
        if max_delay_ms is not None:
            body["maxDelayMs"] = int(max_delay_ms)
        return self._request("POST", "/api/muse/broadcast", body)

    def set_token_limit(
        self,
        name: str,
        action: str,
        *,
        source: str = "akta-trans",
        reset_at: Optional[str] = None,
        reason: Optional[str] = None,
    ) -> Dict[str, Any]:
        """POST /api/muse/accounts/:name/token-limit (report | clear)."""
        if action not in {"report", "clear"}:
            raise ValueError("action must be 'report' or 'clear'")
        body: Dict[str, Any] = {"action": action, "source": source}
        if reset_at:
            body["resetAt"] = reset_at
        if reason:
            body["reason"] = reason
        return self._request("POST", f"/api/muse/accounts/{urllib.parse.quote(name, safe='')}/token-limit", body)


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="AgentLB Muse Provider CLI client")
    p.add_argument("--url", default=None, help="AgentLB base URL (env: AGENT_LB_URL)")
    p.add_argument("--api-key", default=None, help="Client key with allowedProviders=['muse'] (env: AGENT_LB_MUSE_KEY)")
    p.add_argument("--timeout", type=int, default=120, help="HTTP timeout in seconds")

    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status", help="Show Muse fleet & US VPN status")

    p_send = sub.add_parser("send", help="Send prompt to least-loaded healthy Muse account")
    p_send.add_argument("prompt", help="Message/prompt text")
    p_send.add_argument("--thread-id", default=None)

    p_to = sub.add_parser("send-to", help="Send prompt to a specific Muse account (e.g. muse-1)")
    p_to.add_argument("name", help="Account name (e.g. muse-1)")
    p_to.add_argument("prompt", help="Message/prompt text")
    p_to.add_argument("--thread-id", default=None)

    p_bc = sub.add_parser("broadcast", help="Broadcast prompt to all healthy Muse accounts with staggered delay")
    p_bc.add_argument("prompt", help="Message/prompt text")
    p_bc.add_argument("--min-delay-ms", type=int, default=None)
    p_bc.add_argument("--max-delay-ms", type=int, default=None)

    p_lim = sub.add_parser("token-limit", help="Report or clear token-limit state on a Muse account")
    p_lim.add_argument("name", help="Account name (e.g. muse-2)")
    p_lim.add_argument("--action", choices=["report", "clear"], required=True)
    p_lim.add_argument("--source", default="akta-trans")
    p_lim.add_argument("--reset-at", default=None)
    p_lim.add_argument("--reason", default=None)
    return p


def main(argv: Optional[list[str]] = None) -> int:
    args = _build_parser().parse_args(argv)
    client = MuseClient(base_url=args.url, api_key=args.api_key, timeout_sec=args.timeout)
    try:
        if args.cmd == "status":
            out = client.status()
        elif args.cmd == "send":
            out = client.send(args.prompt, thread_id=args.thread_id)
        elif args.cmd == "send-to":
            out = client.send_to(args.name, args.prompt, thread_id=args.thread_id)
        elif args.cmd == "broadcast":
            out = client.broadcast(args.prompt, min_delay_ms=args.min_delay_ms, max_delay_ms=args.max_delay_ms)
        elif args.cmd == "token-limit":
            out = client.set_token_limit(
                args.name,
                args.action,
                source=args.source,
                reset_at=args.reset_at,
                reason=args.reason,
            )
        else:
            raise ValueError(f"Unknown command: {args.cmd}")
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0
    except MuseClientError as exc:
        print(json.dumps({"ok": False, "status": exc.status, "error": str(exc), "payload": exc.payload}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
