package com.agentlb.android

import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgyAccountsResponse
import com.agentlb.android.core.AgyLoginStartResponse
import com.agentlb.android.core.AgyLoginSubmitResponse
import com.agentlb.android.core.AlertsResponse
import com.agentlb.android.core.InspectorResponse
import com.agentlb.android.core.SecureCredentialStore
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.ServerProfile
import com.agentlb.android.core.StatusResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentLbApiClientTest {

    @Test
    fun normalizeBaseUrlHandlesBareHostsPathsAndTrailingSlashes() {
        assertEquals(
            "https://lb.example.com",
            AgentLbApiClient.normalizeBaseUrl("lb.example.com/"),
        )
        assertEquals(
            "http://10.0.0.5:3456",
            AgentLbApiClient.normalizeBaseUrl("http://10.0.0.5:3456/dashboard/"),
        )
        assertEquals(
            "https://lb.example.com",
            AgentLbApiClient.normalizeBaseUrl("https://lb.example.com/agent-lb/"),
        )
        assertEquals(
            "http://127.0.0.1:3456/api/status?compact=1",
            AgentLbApiClient.buildUrl("http://127.0.0.1:3456/", "/api/status?compact=1"),
        )
    }

    @Test
    fun parsesRealAgentLbStatusAndAgyPayloads() {
        val client = AgentLbApiClient()
        val statusJson = """
            {
              "currentByProvider": {"anthropic": "claude-1", "codex": "codex-1"},
              "draining": false,
              "activeRequests": 2,
              "sessions": {"active": 1, "total": 4, "mode": "adaptive"},
              "autoHealthCheck": {
                "enabled": true,
                "intervalSeconds": 900,
                "recoveryIntervalSeconds": 120,
                "recoveryStats": {"attempts": 3, "recovered": 2, "failed": 1, "deadRefreshTokens": 1},
                "recoveryHistory": [{"timestamp": 1800000000000, "account": "codex-1", "provider": "codex", "source": "recovery-cycle", "outcome": "recovered", "status": 200}]
              },
              "accounts": [
                {
                  "id": "acc-1",
                  "name": "codex-1",
                  "provider": "codex",
                  "type": "oauth",
                  "planType": "Plus",
                  "priority": 0,
                  "disabled": false,
                  "status": "active",
                  "unavailable": null,
                  "deadRefreshToken": false,
                  "needsRelogin": false,
                  "quota": {"unified5h": 0.12, "unified7d": 0.34},
                  "usage": {"totalRequests": 42, "lastUsed": "2026-12-03T14:00:00.000Z"}
                }
              ]
            }
        """.trimIndent()
        val parsedStatus = client.json.decodeFromString<StatusResponse>(statusJson)
        assertEquals("codex-1", parsedStatus.currentByProvider?.codex)
        assertEquals(1, parsedStatus.accounts.size)
        assertEquals(0.12, parsedStatus.accounts.first().quota?.unified5h ?: 0.0, 0.001)
        assertEquals("2026-12-03T14:00:00.000Z", parsedStatus.accounts.first().usage?.lastUsed)
        assertEquals(120, parsedStatus.autoHealthCheck?.recoveryIntervalSeconds)
        assertEquals(2, parsedStatus.autoHealthCheck?.recoveryStats?.recovered)
        assertEquals(1, parsedStatus.autoHealthCheck?.recoveryHistory?.size)

        val agyJson = """
            {
              "ok": true,
              "enabled": true,
              "pinned": "agy-111111111111",
              "models": ["gemini-4-hydrogen-low"],
              "accounts": [
                {
                  "id": "agy-111111111111",
                  "email": "user@example.com",
                  "enabled": true,
                  "pinned": true,
                  "subscription": {"id": "g1-ultra-tier", "name": "Google AI Ultra"},
                  "diagnostics": {
                    "status": "available",
                    "routingStatus": "available",
                    "checks": {
                      "quotaSummary": {"status": "subscription_required", "httpStatus": 403}
                    }
                  }
                }
              ]
            }
        """.trimIndent()
        val parsedAgy = client.json.decodeFromString<AgyAccountsResponse>(agyJson)
        assertTrue(parsedAgy.enabled)
        assertEquals("Google AI Ultra", parsedAgy.accounts.first().subscription?.name)
        assertEquals(403, parsedAgy.accounts.first().diagnostics?.checks?.get("quotaSummary")?.httpStatus)

        val loginStart = client.json.decodeFromString<AgyLoginStartResponse>(
            """{"ok":true,"loginId":"abc123","url":"https://accounts.google.com/o/oauth2/auth","expiresAt":1800000060000,"expiresInMs":58000}""",
        )
        assertTrue(loginStart.ok)
        assertEquals("abc123", loginStart.loginId)

        val loginSubmit = client.json.decodeFromString<AgyLoginSubmitResponse>(
            """{"ok":true,"account":{"id":"agy-222222222222","email":"new@example.com","enabled":true}}""",
        )
        assertTrue(loginSubmit.ok)
        assertEquals("new@example.com", loginSubmit.account?.email)
    }

    @Test
    fun multiServerConfigResolvesActiveProfileAndDefaultNames() {
        val p1 = ServerProfile(id = "p1", name = "Dom", baseUrl = "http://10.0.0.1:3456", apiKey = "tc-1")
        val p2 = ServerProfile(id = "p2", name = "Biuro", baseUrl = "https://lb.example.com", apiKey = "tc-2")
        val cfg = ServerConfig(profiles = listOf(p1, p2), activeProfileId = "p2")
        assertTrue(cfg.isConfigured)
        assertEquals("Biuro", cfg.serverName)
        assertEquals("https://lb.example.com", cfg.baseUrl)
        assertEquals("tc-2", cfg.apiKey)

        val fallback = cfg.copy(activeProfileId = "missing")
        assertEquals("Dom", fallback.serverName)
        assertEquals("lb.example.com", SecureCredentialStore.defaultProfileName("https://lb.example.com:8443/path"))
    }

    @Test
    fun validatesGoogleOAuthUrlsStrictly() {
        assertTrue(AgentLbApiClient.isSafeGoogleOAuthUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=123"))
        assertTrue(!AgentLbApiClient.isSafeGoogleOAuthUrl("http://accounts.google.com/o/oauth2/v2/auth"))
        assertTrue(!AgentLbApiClient.isSafeGoogleOAuthUrl("intent://evil/#Intent;end"))
        assertTrue(!AgentLbApiClient.isSafeGoogleOAuthUrl("https://evil.example/o/oauth2/auth"))
        assertTrue(!AgentLbApiClient.isSafeGoogleOAuthUrl("https://user@accounts.google.com/o/oauth2/auth"))
        assertTrue(!AgentLbApiClient.isSafeGoogleOAuthUrl("https://accounts.google.com/other"))
    }

    @Test
    fun validatesClaudeAndCodexOAuthUrlsStrictly() {
        assertTrue(AgentLbApiClient.isSafeProviderOAuthUrl("https://claude.ai/oauth/authorize?code=true&state=abc", "anthropic"))
        assertTrue(AgentLbApiClient.isSafeProviderOAuthUrl("https://console.anthropic.com/oauth/authorize?state=abc", "anthropic"))
        assertTrue(!AgentLbApiClient.isSafeProviderOAuthUrl("https://auth.openai.com/oauth/authorize?state=abc", "anthropic"))
        assertTrue(!AgentLbApiClient.isSafeProviderOAuthUrl("http://claude.ai/oauth/authorize?state=abc", "anthropic"))

        assertTrue(AgentLbApiClient.isSafeProviderOAuthUrl("https://auth.openai.com/oauth/authorize?response_type=code&state=abc", "codex"))
        assertTrue(!AgentLbApiClient.isSafeProviderOAuthUrl("https://claude.ai/oauth/authorize?state=abc", "codex"))
        assertTrue(!AgentLbApiClient.isSafeProviderOAuthUrl("https://auth.openai.com.evil.example/oauth/authorize", "codex"))
    }

    @Test
    fun parsesV13AlertsInspectorEncryptionAndQuotaForecastPayloads() {
        val client = AgentLbApiClient()

        val statusV27Json = """
            {
              "draining": false,
              "activeRequests": 1,
              "storageEncryption": {
                "enabled": true,
                "source": "env",
                "algorithm": "aes-256-gcm",
                "kekId": "a1b2c3d4"
              },
              "accounts": [
                {
                  "id": "acc-claude-1",
                  "name": "claude-max",
                  "provider": "anthropic",
                  "quota": {"unified5h": 0.85, "unified7d": 0.40},
                  "quotaForecast": {
                    "window5h": {
                      "utilization": 0.85,
                      "remainingMs": 7200000,
                      "etaToLimitMs": 1800000,
                      "willExhaustBeforeReset": true,
                      "status": "critical"
                    },
                    "soonestEtaMs": 1800000,
                    "atRisk": true
                  }
                }
              ]
            }
        """.trimIndent()
        val statusV27 = client.json.decodeFromString<StatusResponse>(statusV27Json)
        assertTrue(statusV27.storageEncryption?.enabled == true)
        assertEquals("aes-256-gcm", statusV27.storageEncryption?.algorithm)
        assertEquals("a1b2c3d4", statusV27.storageEncryption?.kekId)
        val forecast = statusV27.accounts.first().quotaForecast
        assertTrue(forecast?.atRisk == true)
        assertEquals(1800000L, forecast?.soonestEtaMs)
        assertEquals("critical", forecast?.window5h?.status)

        val alertsJson = """
            {
              "ok": true,
              "evaluatedAt": "2026-12-04T11:00:00.000Z",
              "firingCount": 2,
              "alerts": [
                {
                  "id": "client_budget_status",
                  "name": "client_budget_status",
                  "severity": "critical",
                  "firing": true,
                  "summary": "1 client key(s) exceeded USD budget (0 more near limit)",
                  "i18nKey": "alert.client_budget_status",
                  "since": "2026-12-04T10:55:00.000Z"
                },
                {
                  "id": "ttft_spike",
                  "name": "ttft_spike",
                  "severity": "warning",
                  "firing": false,
                  "summary": "TTFT p95 within threshold (< 15000ms)"
                }
              ]
            }
        """.trimIndent()
        val alerts = client.json.decodeFromString<AlertsResponse>(alertsJson)
        assertTrue(alerts.ok)
        assertEquals(2, alerts.alerts.size)
        assertEquals("client_budget_status", alerts.alerts.first().stableRuleId)
        assertTrue(alerts.alerts.first().firing)
        assertFalse(alerts.alerts[1].firing)

        val inspectorJson = """
            {
              "ok": true,
              "totalBuffered": 12,
              "latestId": 42,
              "hasMore": false,
              "stats": {"buffered": 12, "capacity": 1000, "totalRecorded": 42, "latestId": 42, "subscribers": 1},
              "items": [
                {
                  "id": 42,
                  "reqId": "req-abc",
                  "ts": 1800000000000,
                  "method": "POST",
                  "path": "/v1/messages",
                  "client": "workstation-1",
                  "provider": "anthropic",
                  "requestedModel": "claude-sonnet-4-6",
                  "finalModel": "claude-sonnet-4-6",
                  "account": "claude-max",
                  "status": 200,
                  "ttftMs": 420,
                  "durationMs": 1850,
                  "inputTokens": 1200,
                  "outputTokens": 350,
                  "cacheReadTokens": 800,
                  "failoverCount": 1,
                  "failoverReason": "429_rate_limit",
                  "routingReason": "priority-failover",
                  "attempts": [
                    {"account": "claude-1", "provider": "anthropic", "status": 429, "reason": "rate_limit", "durationMs": 120},
                    {"account": "claude-max", "provider": "anthropic", "status": 200, "reason": "ok", "durationMs": 1730}
                  ]
                }
              ]
            }
        """.trimIndent()
        val inspector = client.json.decodeFromString<InspectorResponse>(inspectorJson)
        assertTrue(inspector.ok)
        assertEquals(12, inspector.totalBuffered)
        assertEquals(1, inspector.items.size)
        val ev = inspector.items.first()
        assertEquals("claude-sonnet-4-6", ev.displayModel)
        assertEquals(1550L, ev.totalTokens)
        assertFalse(ev.isError)
        assertTrue(ev.hasFailover)
        assertEquals(2, ev.attempts.size)
        assertEquals(429, ev.attempts.first().status)

        assertEquals(
            "/api/inspector/requests?limit=200&failoverOnly=1&statusClass=5xx&provider=codex",
            AgentLbApiClient.buildInspectorRequestsPath(
                limit = 999,
                failoverOnly = true,
                statusClass = " 5XX ",
                provider = "CODEX",
            ),
        )
        assertEquals(
            "/api/inspector/requests?limit=1",
            AgentLbApiClient.buildInspectorRequestsPath(
                limit = 0,
                failoverOnly = false,
                statusClass = "9xx&evil=1",
                provider = "unknown;drop",
            ),
        )
    }
}
