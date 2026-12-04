package com.agentlb.android

import com.agentlb.android.core.AccountError
import com.agentlb.android.core.AgyAccount
import com.agentlb.android.core.AgyAccountsResponse
import com.agentlb.android.core.AgyDiagnostics
import com.agentlb.android.core.AlertSeverity
import com.agentlb.android.core.AlertsResponse
import com.agentlb.android.core.CurrentByProvider
import com.agentlb.android.core.FleetAlertEvaluator
import com.agentlb.android.core.PoolAccount
import com.agentlb.android.core.ServerAlertRule
import com.agentlb.android.core.StatusResponse
import com.agentlb.android.widget.AgentLbWidgetProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class FleetAlertEvaluatorTest {

    @Test
    fun detectsAuthErrorsExpiringTokensQuotaExhaustionAndAgyRestrictions() {
        val now = 1_800_000_000_000L
        val status = StatusResponse(
            accounts = listOf(
                PoolAccount(
                    id = "c1",
                    name = "codex-401",
                    provider = "codex",
                    status = "error",
                    unavailable = "auth",
                    lastError = AccountError(reason = "auth", status = 401, error = "Invalidated OAuth token"),
                ),
                PoolAccount(
                    id = "c2",
                    name = "claude-expiring",
                    provider = "anthropic",
                    type = "oauth",
                    hasRefreshToken = false,
                    expiresAt = now + 30 * 60_000L,
                ),
                PoolAccount(
                    id = "c3",
                    name = "disabled-ignored",
                    provider = "codex",
                    disabled = true,
                    unavailable = "auth",
                ),
            ),
        )
        val agy = AgyAccountsResponse(
            enabled = true,
            accounts = listOf(
                AgyAccount(
                    id = "agy-1",
                    email = "starter@example.com",
                    enabled = true,
                    diagnostics = AgyDiagnostics(status = "subscription_required", routingStatus = "subscription_required"),
                ),
                AgyAccount(
                    id = "agy-2",
                    email = "healthy@example.com",
                    enabled = true,
                    diagnostics = AgyDiagnostics(status = "available", routingStatus = "available"),
                ),
            ),
        )

        val alerts = FleetAlertEvaluator.evaluate(status, agy, nowMs = now)
        assertEquals(3, alerts.size)
        assertTrue(alerts.any { it.key == "pool:c1:auth" && it.severity == AlertSeverity.CRITICAL })
        assertTrue(alerts.any { it.key == "pool:c2:expiring" && it.severity == AlertSeverity.WARNING })
        assertTrue(alerts.any { it.key == "agy:agy-1:subscription_required" && it.severity == AlertSeverity.CRITICAL })

        val onlyNew = FleetAlertEvaluator.diffNewAlerts(alerts, setOf("pool:c1:auth"))
        assertEquals(2, onlyNew.size)
        assertTrue(onlyNew.none { it.key == "pool:c1:auth" })

        val widget = AgentLbWidgetProvider.buildSnapshot(
            serverName = "Produkcja",
            status = status.copy(
                currentByProvider = CurrentByProvider(anthropic = "claude-ok", codex = "codex-ok"),
                draining = true,
            ),
            agy = agy,
            nowMs = now,
        )
        assertEquals("Produkcja", widget.serverName)
        assertEquals("claude-ok", widget.claudeActive)
        assertEquals("codex-ok", widget.codexActive)
        assertEquals("healthy@example.com", widget.agyActive)
        assertEquals(3, widget.alertCount)
        assertTrue(widget.draining)

        val deadRefreshStatus = StatusResponse(
            accounts = listOf(
                PoolAccount(
                    id = "c-dead",
                    name = "codex-dead-rt",
                    provider = "codex",
                    status = "error",
                    deadRefreshToken = true,
                    needsRelogin = true,
                ),
            ),
        )
        val deadAlerts = FleetAlertEvaluator.evaluate(deadRefreshStatus, null, nowMs = now)
        assertEquals(1, deadAlerts.size)
        assertEquals("pool:c-dead:dead_refresh", deadAlerts.first().key)
        assertEquals(AlertSeverity.CRITICAL, deadAlerts.first().severity)
    }

    @Test
    fun mergesFiringServerAlertEngineRulesAndDeduplicatesByStableKey() {
        val now = 1_800_000_000_000L
        val serverAlerts = AlertsResponse(
            ok = true,
            firingCount = 2,
            alerts = listOf(
                ServerAlertRule(
                    id = "client_budget_status",
                    name = "client_budget_status",
                    severity = "critical",
                    firing = true,
                    summary = "1 client key(s) exceeded USD budget",
                ),
                ServerAlertRule(
                    id = "pool_quota_high",
                    name = "pool_quota_high",
                    severity = "warning",
                    firing = true,
                    summary = "Pool quota utilization high (>= 90%)",
                ),
                ServerAlertRule(
                    id = "high_error_rate",
                    name = "high_error_rate",
                    severity = "critical",
                    firing = false,
                    summary = "Error rate normal",
                ),
                ServerAlertRule(
                    id = "client_budget_status",
                    name = "client_budget_status",
                    severity = "critical",
                    firing = true,
                    summary = "Duplicate rule entry",
                ),
            ),
        )

        val alerts = FleetAlertEvaluator.evaluate(
            status = StatusResponse(),
            agy = null,
            nowMs = now,
            serverAlerts = serverAlerts,
        )
        assertEquals(2, alerts.size)
        assertTrue(alerts.any { it.key == "server:client_budget_status" && it.severity == AlertSeverity.CRITICAL })
        assertTrue(alerts.any { it.key == "server:pool_quota_high" && it.severity == AlertSeverity.WARNING })

        val freshOnly = FleetAlertEvaluator.diffNewAlerts(alerts, setOf("server:pool_quota_high"))
        assertEquals(1, freshOnly.size)
        assertEquals("server:client_budget_status", freshOnly.first().key)

        val widget = AgentLbWidgetProvider.buildSnapshot(
            serverName = "Produkcja",
            status = StatusResponse(),
            agy = null,
            nowMs = now,
            serverAlerts = serverAlerts,
        )
        assertEquals(2, widget.alertCount)
    }
}
