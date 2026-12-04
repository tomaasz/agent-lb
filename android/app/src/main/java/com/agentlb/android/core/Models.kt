package com.agentlb.android.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class ServerProfile(
    val id: String,
    val name: String,
    val baseUrl: String,
    val apiKey: String,
)

@Serializable
data class ServerConfig(
    val profiles: List<ServerProfile> = emptyList(),
    val activeProfileId: String? = null,
    val backgroundAlertsEnabled: Boolean = true,
    val pollIntervalSeconds: Int = 15,
) {
    val activeProfile: ServerProfile?
        get() = profiles.firstOrNull { it.id == activeProfileId } ?: profiles.firstOrNull()

    val baseUrl: String
        get() = activeProfile?.baseUrl.orEmpty()

    val apiKey: String
        get() = activeProfile?.apiKey.orEmpty()

    val serverName: String
        get() = activeProfile?.name?.takeIf { it.isNotBlank() } ?: baseUrl

    val isConfigured: Boolean
        get() = baseUrl.isNotBlank() && apiKey.isNotBlank()
}

@Serializable
data class WidgetSnapshot(
    val serverName: String = "Agent LB",
    val claudeActive: String? = null,
    val codexActive: String? = null,
    val agyActive: String? = null,
    val alertCount: Int = 0,
    val draining: Boolean = false,
    val updatedAtMs: Long = 0L,
    val errorText: String? = null,
)

@Serializable
data class StatusResponse(
    val currentAccount: String? = null,
    val currentByProvider: CurrentByProvider? = null,
    val draining: Boolean = false,
    val activeRequests: Int = 0,
    val sessions: SessionsSummary? = null,
    val autoHealthCheck: AutoHealthCheckStatus? = null,
    val storageEncryption: StorageEncryptionInfo? = null,
    val accounts: List<PoolAccount> = emptyList(),
)

@Serializable
data class StorageEncryptionInfo(
    val enabled: Boolean = false,
    val source: String? = null,
    val algorithm: String? = null,
    val kekId: String? = null,
    val error: String? = null,
)

@Serializable
data class CurrentByProvider(
    val anthropic: String? = null,
    val codex: String? = null,
)

@Serializable
data class SessionsSummary(
    val active: Int = 0,
    val total: Int = 0,
    val mode: String? = null,
)

@Serializable
data class RecoveryStats(
    val attempts: Int = 0,
    val recovered: Int = 0,
    val failed: Int = 0,
    val deadRefreshTokens: Int = 0,
    val lastRecoveredAt: Long? = null,
    val lastFailureAt: Long? = null,
)

@Serializable
data class RecoveryEvent(
    val timestamp: Long = 0L,
    val account: String = "",
    val provider: String = "anthropic",
    val source: String = "",
    val outcome: String = "",
    val status: Int? = null,
    val reason: String? = null,
    val durationMs: Long? = null,
    val error: String? = null,
)

@Serializable
data class AutoHealthCheckStatus(
    val enabled: Boolean = false,
    val intervalSeconds: Int = 900,
    val recoveryIntervalSeconds: Int? = null,
    val isRunning: Boolean = false,
    val nextRunAt: Long? = null,
    val recoveryStats: RecoveryStats? = null,
    val recoveryHistory: List<RecoveryEvent> = emptyList(),
    val recoveryHistoryTotal: Int = 0,
)

@Serializable
data class PoolOAuthStartResponse(
    val ok: Boolean = false,
    val authUrl: String? = null,
    val state: String? = null,
    val provider: String? = null,
    val error: String? = null,
)

@Serializable
data class PoolAccount(
    val id: String? = null,
    val name: String = "",
    val type: String = "oauth",
    val provider: String = "anthropic",
    val planType: String? = null,
    val email: String? = null,
    val hasClaudeMax: Boolean? = null,
    val hasClaudePro: Boolean? = null,
    val priority: Int = 0,
    val disabled: Boolean = false,
    val status: String = "active",
    val unavailable: String? = null,
    val expiresAt: Long? = null,
    val hasRefreshToken: Boolean = false,
    val deadRefreshToken: Boolean = false,
    val needsRelogin: Boolean = false,
    val lastError: AccountError? = null,
    val lastTest: AccountTestResult? = null,
    val quota: AccountQuota? = null,
    val quotaForecast: AccountQuotaForecast? = null,
    val usage: AccountUsage? = null,
    val circuitBreaker: CircuitBreakerStatus? = null,
    val sessions: Int = 0,
) {
    val stableId: String
        get() = id?.takeIf { it.isNotBlank() } ?: name

    val displayPlan: String
        get() = when {
            hasClaudeMax == true -> "Max"
            hasClaudePro == true -> "Pro"
            !planType.isNullOrBlank() -> planType
            type == "api_key" -> "API Key"
            else -> type.uppercase()
        }
}

@Serializable
data class AccountError(
    val reason: String? = null,
    val status: Int? = null,
    val error: String? = null,
    val timestamp: Long? = null,
)

@Serializable
data class AccountTestResult(
    val ok: Boolean = false,
    val status: Int? = null,
    val reason: String? = null,
    val durationMs: Long? = null,
    val model: String? = null,
    val error: String? = null,
    val timestamp: Long? = null,
)

@Serializable
data class AccountQuota(
    val unified5h: Double? = null,
    val unified7d: Double? = null,
    val unified5hReset: Long? = null,
    val unified7dReset: Long? = null,
    val unifiedStatus: String? = null,
)

@Serializable
data class QuotaForecastWindow(
    val utilization: Double? = null,
    val resetAt: Long? = null,
    val remainingMs: Long? = null,
    val etaToLimitMs: Long? = null,
    val willExhaustBeforeReset: Boolean = false,
    val status: String = "ok",
)

@Serializable
data class AccountQuotaForecast(
    val window5h: QuotaForecastWindow? = null,
    val window7d: QuotaForecastWindow? = null,
    val soonestEtaMs: Long? = null,
    val atRisk: Boolean = false,
)

@Serializable
data class AccountUsage(
    val totalRequests: Long = 0,
    val totalInputTokens: Long = 0,
    val totalOutputTokens: Long = 0,
    val lastUsed: String? = null,
)

@Serializable
data class CircuitBreakerStatus(
    val state: String? = null,
)

@Serializable
data class AgyAccountsResponse(
    val ok: Boolean = true,
    val enabled: Boolean = true,
    val pinned: String? = null,
    val accounts: List<AgyAccount> = emptyList(),
    val models: List<String> = emptyList(),
    val events: List<AgyEvent> = emptyList(),
)

@Serializable
data class AgyAccount(
    val id: String = "",
    val email: String = "",
    val name: String? = null,
    val order: Int = 0,
    val enabled: Boolean = true,
    val pinned: Boolean = false,
    val quotaUntil: Long? = null,
    val quotaMessage: String? = null,
    val health: AgyHealth? = null,
    val subscription: AgySubscription? = null,
    val diagnostics: AgyDiagnostics? = null,
    val stats: AgyStats? = null,
    val usedBy: List<String> = emptyList(),
    val modelCatalog: AgyModelCatalog? = null,
) {
    val displayName: String
        get() = name?.takeIf { it.isNotBlank() } ?: email.ifBlank { id }

    val effectiveDiagStatus: String?
        get() = diagnostics?.routingStatus ?: diagnostics?.status

    val isRestricted: Boolean
        get() = effectiveDiagStatus in RESTRICTED_AGY_STATUSES || health?.requiresReview == true

    companion object {
        val RESTRICTED_AGY_STATUSES = setOf(
            "auth_invalid",
            "forbidden",
            "validation_required",
            "subscription_required",
            "tos_violation",
        )
    }
}

@Serializable
data class AgyHealth(
    val reason: String? = null,
    val failures: Int = 0,
    val until: Long? = null,
    val requiresReview: Boolean = false,
    val appealUrl: String? = null,
    val validationUrl: String? = null,
)

@Serializable
data class AgySubscription(
    val id: String? = null,
    val name: String? = null,
    val updatedAt: Long? = null,
)

@Serializable
data class AgyDiagnostics(
    val status: String? = null,
    val routingStatus: String? = null,
    val reason: String? = null,
    val checkedAt: Long? = null,
    val httpStatus: Int? = null,
    val validationUrl: String? = null,
    val appealUrl: String? = null,
    val checks: Map<String, AgyStageCheck> = emptyMap(),
    val telemetry: AgyTelemetry? = null,
)

@Serializable
data class AgyStageCheck(
    val status: String? = null,
    val reason: String? = null,
    val httpStatus: Int? = null,
)

@Serializable
data class AgyTelemetry(
    val models: AgyModelTelemetry? = null,
    val quotaSummary: AgyQuotaTelemetry? = null,
)

@Serializable
data class AgyModelTelemetry(
    val observedAt: Long? = null,
    val stale: Boolean = false,
    val data: List<AgyQuotaEntry> = emptyList(),
)

@Serializable
data class AgyQuotaTelemetry(
    val observedAt: Long? = null,
    val stale: Boolean = false,
    val data: List<AgyQuotaEntry> = emptyList(),
)

@Serializable
data class AgyQuotaEntry(
    val id: String = "",
    val displayName: String? = null,
    val groupName: String? = null,
    val remainingFraction: Double? = null,
    val resetAt: Long? = null,
)

@Serializable
data class AgyStats(
    val requests: Long = 0,
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val lastAt: Long? = null,
)

@Serializable
data class AgyModelCatalog(
    val models: List<String> = emptyList(),
    val stale: Boolean = false,
)

@Serializable
data class AgyEvent(
    val at: Long = 0,
    val accountId: String? = null,
    val client: String? = null,
    val model: String? = null,
    val outcome: String? = null,
    val durationMs: Long? = null,
)

@Serializable
data class BasicActionResponse(
    val ok: Boolean = false,
    val error: String? = null,
    val message: String? = null,
    val draining: Boolean? = null,
    val checked: Int? = null,
    val failed: Int? = null,
    val restricted: Int? = null,
    val diagnosticsStatus: String? = null,
    val ms: Long? = null,
    val model: String? = null,
)

@Serializable
data class AgyLoginStartResponse(
    val ok: Boolean = false,
    val loginId: String? = null,
    val url: String? = null,
    val expiresAt: Long? = null,
    val expiresInMs: Long? = null,
    val error: String? = null,
)

@Serializable
data class AgyLoginSubmitResponse(
    val ok: Boolean = false,
    val account: AgyAccount? = null,
    val error: String? = null,
)

@Serializable
data class TestChatRequest(
    val provider: String,
    val account: String? = null,
    val model: String? = null,
    val message: String,
)

@Serializable
data class TestChatResponse(
    val ok: Boolean = false,
    val status: Int? = null,
    val provider: String? = null,
    val account: String? = null,
    val model: String? = null,
    val reply: String? = null,
    val error: String? = null,
    val durationMs: Long? = null,
    @SerialName("usage")
    val usage: TestChatUsage? = null,
)

@Serializable
data class TestChatUsage(
    @SerialName("input_tokens")
    val inputTokens: Int? = null,
    @SerialName("output_tokens")
    val outputTokens: Int? = null,
    @SerialName("prompt_tokens")
    val promptTokens: Int? = null,
    @SerialName("completion_tokens")
    val completionTokens: Int? = null,
) {
    val totalTokens: Int
        get() = (inputTokens ?: promptTokens ?: 0) + (outputTokens ?: completionTokens ?: 0)
}

@Serializable
data class ServerAlertRule(
    val id: String = "",
    val name: String = "",
    val severity: String = "warning",
    val firing: Boolean = false,
    val summary: String = "",
    val i18nKey: String? = null,
    val since: String? = null,
) {
    val stableRuleId: String
        get() = id.ifBlank { name }.ifBlank { "unknown" }
}

@Serializable
data class AlertsResponse(
    val ok: Boolean = true,
    val alerts: List<ServerAlertRule> = emptyList(),
    val evaluatedAt: String? = null,
    val firingCount: Int = 0,
)

@Serializable
data class InspectorAttempt(
    val account: String? = null,
    val provider: String? = null,
    val status: Int? = null,
    val reason: String? = null,
    val durationMs: Long? = null,
)

@Serializable
data class InspectorEvent(
    val id: Long = 0L,
    val reqId: String? = null,
    val ts: Long = 0L,
    val method: String = "POST",
    val path: String = "/",
    val client: String? = null,
    val sessionIdPrefix: String? = null,
    val provider: String = "unknown",
    val requestedModel: String? = null,
    val finalModel: String? = null,
    val account: String? = null,
    val accountId: String? = null,
    val status: Int = 0,
    val ttftMs: Long? = null,
    val durationMs: Long = 0L,
    val inputTokens: Long = 0L,
    val outputTokens: Long = 0L,
    val cacheReadTokens: Long = 0L,
    val cacheCreationTokens: Long = 0L,
    val failoverCount: Int = 0,
    val failoverReason: String? = null,
    val routingReason: String? = null,
    val attempts: List<InspectorAttempt> = emptyList(),
) {
    val displayModel: String
        get() = when {
            !requestedModel.isNullOrBlank() && !finalModel.isNullOrBlank() && requestedModel != finalModel ->
                "$requestedModel → $finalModel"
            !finalModel.isNullOrBlank() -> finalModel
            !requestedModel.isNullOrBlank() -> requestedModel
            else -> path
        }

    val totalTokens: Long
        get() = inputTokens + outputTokens

    val isError: Boolean
        get() = status == 0 || status >= 400

    val hasFailover: Boolean
        get() = failoverCount > 0 || !failoverReason.isNullOrBlank()
}

@Serializable
data class InspectorStats(
    val buffered: Int = 0,
    val capacity: Int = 0,
    val totalRecorded: Long = 0L,
    val latestId: Long = 0L,
    val subscribers: Int = 0,
)

@Serializable
data class InspectorResponse(
    val ok: Boolean = true,
    val items: List<InspectorEvent> = emptyList(),
    val totalBuffered: Int = 0,
    val latestId: Long = 0L,
    val hasMore: Boolean = false,
    val nextBeforeId: Long? = null,
    val stats: InspectorStats? = null,
)
