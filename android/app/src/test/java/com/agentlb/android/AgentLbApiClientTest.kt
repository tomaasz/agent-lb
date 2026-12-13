package com.agentlb.android

import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgentLbApiException
import com.agentlb.android.core.AgyAccountsResponse
import com.agentlb.android.core.AgyLoginStartResponse
import com.agentlb.android.core.AgyLoginSubmitResponse
import com.agentlb.android.core.AlertsResponse
import com.agentlb.android.core.InspectorAccountFilter
import com.agentlb.android.core.InspectorEvent
import com.agentlb.android.core.InspectorResponse
import com.agentlb.android.core.SecureCredentialStore
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.ServerProfile
import com.agentlb.android.core.StatusResponse
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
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
    fun parsesWebQuotaAndAccountAttributionFields() {
        val json = AgentLbApiClient().json
        val account = json.decodeFromString<AgyAccountsResponse>(
            """{"accounts":[{"id":"agy-one","busy":2,
                "activeLeases":[{"client":"station","host":"devbox","pid":42}],
                "burnRate":{"station":{"tokPerMin":25,"reqPerMin":1.2}},
                "stats":{"byClient":{"station":{"requests":2,"sources":{"proxy":{"ip":"192.0.2.1","tokens":73}}}},
                         "byModel":{"gemini":{"inputTokens":70,"outputTokens":3}}},
                "diagnostics":{"telemetry":{"quotaSummary":{"data":[{"id":"gemini-5h","remainingFraction":0.75,
                   "source":"cli","observedAt":1800000000000,"stale":false}]}}}
            }],"events":[{"accountId":"agy-one","status":200,"host":"devbox","inputTokens":15,"summary":"Test OK"}],
               "queue":[{"accountId":"agy-one","queued":3}]}""",
        )
        val agy = account.accounts.single()
        assertEquals(2, agy.busy)
        assertEquals("devbox", agy.activeLeases.single().host)
        assertEquals(25L, agy.burnRate.getValue("station").tokensPerMin)
        assertEquals(1.2, agy.burnRate.getValue("station").requestsPerMin, 0.001)
        assertEquals(73L, agy.stats?.byClient?.get("station")?.sources?.get("proxy")?.tokens)
        assertEquals(70L, agy.stats?.byModel?.get("gemini")?.inputTokens)
        val bucket = agy.diagnostics?.telemetry?.quotaSummary?.data?.single()
        assertEquals("cli", bucket?.source)
        assertEquals(1800000000000L, bucket?.observedAt)
        assertEquals(200, account.events.single().status)
        assertEquals("Test OK", account.events.single().summary)
        assertEquals(3, account.queue.single().queued)
        val fleet = json.decodeFromString<StatusResponse>(
            """{"accounts":[{"usage":{"byClient":{"station":{"totalTokens":83}},"byModel":{"model":{"requests":5}}}}]}""",
        ).accounts.single()
        assertEquals(83L, fleet.usage?.byClient?.get("station")?.totalTokens)
        assertEquals(5L, fleet.usage?.byModel?.get("model")?.requests)
    }

    @Test
    fun inspectorAccountFilterEncodesSearchAndKeepsStableAccountIdentity() {
        assertEquals(
            "/api/inspector/requests?limit=80&provider=agy&account=A+B%26C",
            AgentLbApiClient.buildInspectorRequestsPath(provider = "agy", account = "A B&C"),
        )
        val filter = InspectorAccountFilter("account-id", "Account name", "agy")
        assertTrue(filter.matches(InspectorEvent(accountId = "account-id", account = "Old name", provider = "agy")))
        assertTrue(filter.matches(InspectorEvent(account = "Account name", provider = "agy")))
        assertFalse(filter.matches(InspectorEvent(accountId = "other", account = "Account name", provider = "agy")))
        assertFalse(filter.matches(InspectorEvent(accountId = "account-id", provider = "codex")))
        assertTrue(InspectorAccountFilter("", "legacy", "anthropic").matches(
            InspectorEvent(accountId = "name:anthropic:legacy", account = "legacy", provider = "anthropic"),
        ))
    }

    @Test
    fun adminRequestsDoNotFollowRedirects() = runBlocking {
        val redirected = AtomicBoolean(false)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/users") { exchange ->
            exchange.responseHeaders.add("Location", "/redirected")
            exchange.sendResponseHeaders(302, -1)
            exchange.close()
        }
        server.createContext("/redirected") { exchange ->
            redirected.set(true)
            exchange.sendResponseHeaders(200, -1)
            exchange.close()
        }
        server.start()
        try {
            val profile = ServerProfile("test", "Test", "http://127.0.0.1:${server.address.port}", "test-key")
            val config = ServerConfig(profiles = listOf(profile), activeProfileId = profile.id)
            val error = runCatching { AgentLbApiClient().executeAdminRequest(config, "/api/users") }.exceptionOrNull()
            assertEquals(302, (error as? AgentLbApiException)?.httpStatus)
            assertFalse(redirected.get())
        } finally {
            server.stop(0)
        }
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

    @Test
    fun fetchFleetCapacityRequestsCapacityPathAndApiKey() = runBlocking {
        val seenPath = AtomicReference<String>()
        val seenKey = AtomicReference<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/fleet/capacity") { exchange ->
            seenPath.set(exchange.requestURI.path)
            seenKey.set(exchange.requestHeaders.getFirst("x-api-key"))
            val body = """{"ok":true,"overall":{"remaining5hPct":72,"remaining24hPct":61,"enabledAccounts":3,"status":"healthy"},"tiers":{}}"""
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val profile = ServerProfile("test", "Test", "http://127.0.0.1:${server.address.port}", "test-key")
            val config = ServerConfig(profiles = listOf(profile), activeProfileId = profile.id)
            val capacity = AgentLbApiClient().fetchFleetCapacity(config)
            assertEquals("/api/fleet/capacity", seenPath.get())
            assertEquals("test-key", seenKey.get())
            assertEquals(72, capacity.remaining5hPct)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun fetchPromptCacheSummaryRequestsAnalyticsRangeAndDecodesPromptCache() = runBlocking {
        val seenPath = AtomicReference<String>()
        val seenQuery = AtomicReference<String>()
        val seenKey = AtomicReference<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/analytics") { exchange ->
            seenPath.set(exchange.requestURI.path)
            seenQuery.set(exchange.requestURI.rawQuery)
            seenKey.set(exchange.requestHeaders.getFirst("x-api-key"))
            val body = """
                {"ok":true,"promptCache":{"cacheHitPct":90.5,"estimatedSavingsUsd":1.2,"cacheBreaks":3},
                 "byAccount":[{"id":"ignored"}],"series":[1,2,3]}
            """.trimIndent()
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val profile = ServerProfile("test", "Test", "http://127.0.0.1:${server.address.port}", "test-key")
            val config = ServerConfig(profiles = listOf(profile), activeProfileId = profile.id)
            val summary = AgentLbApiClient().fetchPromptCacheSummary(config)
            assertEquals("/api/analytics", seenPath.get())
            assertEquals("range=24h", seenQuery.get())
            assertEquals("test-key", seenKey.get())
            assertEquals(90.5, summary.cacheHitPct!!, 0.001)
            assertEquals(1.2, summary.estimatedSavingsUsd!!, 0.001)
            assertEquals(3, summary.cacheBreaks)
        } finally {
            server.stop(0)
        }
    }
}
