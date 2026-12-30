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
    val museSummary: String? = null,
    val alertCount: Int = 0,
    val draining: Boolean = false,
    val updatedAtMs: Long = 0L,
    val errorText: String? = null,
    val remaining5hPct: Int? = null,
    val remaining24hPct: Int? = null,
    val enabledAccounts: Int = 0,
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
    val grok: String? = null,
    val byok: String? = null,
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
    val restrictedAccess: Boolean = false,
    val upstream: String? = null,
    val upstreamLabel: String? = null,
    val authMode: String? = null,
    val defaultModel: String? = null,
    val modelMap: Map<String, String>? = null,
    val quotaUrl: String? = null,
    val preset: String? = null,
    val allowPrivateUpstream: Boolean = false,
    val hasBackendQuota: Boolean = false,
    val expiresAt: Long? = null,
    val hasRefreshToken: Boolean = false,
    val deadRefreshToken: Boolean = false,
    val needsRelogin: Boolean = false,
    val lastError: AccountError? = null,
    val lastTest: AccountTestResult? = null,
    val quota: AccountQuota? = null,
    val quotaForecast: AccountQuotaForecast? = null,
    val usage: AccountUsage? = null,
    val burnRate: Map<String, AccountBurnRate> = emptyMap(),
    val circuitBreaker: CircuitBreakerStatus? = null,
    val sessions: Int = 0,
) {
    val stableId: String
        get() = id?.takeIf { it.isNotBlank() } ?: name

    val isApiKey: Boolean
        get() = type.lowercase() in API_KEY_TYPES

    val isGrok: Boolean
        get() = provider.equals("grok", ignoreCase = true) || preset.equals("grok", ignoreCase = true)

    val isLocalEndpoint: Boolean
        get() {
            if (allowPrivateUpstream) return true
            if (preset.equals("ollama", ignoreCase = true) ||
                preset.equals("vllm", ignoreCase = true) ||
                preset.equals("lmstudio", ignoreCase = true)
            ) {
                return true
            }
            val tokens = listOfNotNull(upstream, upstreamLabel, preset).joinToString(" ").lowercase()
            return LOCAL_ENDPOINT_REGEX.containsMatchIn(tokens)
        }

    val isByokOrCustom: Boolean
        get() = isApiKey || !upstream.isNullOrBlank() || !upstreamLabel.isNullOrBlank() ||
            (!preset.isNullOrBlank() && !preset.equals("grok", ignoreCase = true))

    val effectiveUpstreamLabel: String?
        get() {
            val explicit = upstreamLabel?.trim()?.takeIf { it.isNotEmpty() }
            if (explicit != null) return explicit
            val raw = upstream?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            return runCatching { java.net.URI(raw).host?.takeIf { it.isNotBlank() } }.getOrNull() ?: raw
        }

    val displayPlan: String
        get() = when {
            hasClaudeMax == true -> "Max"
            hasClaudePro == true -> "Pro"
            !planType.isNullOrBlank() -> planType
            isApiKey -> "API Key"
            else -> type.uppercase()
        }

    companion object {
        private val API_KEY_TYPES = setOf("api", "apikey", "api-key", "api_key")
        private val LOCAL_ENDPOINT_REGEX =
            Regex("""\b(localhost|127\.0\.0\.1|0\.0\.0\.0|ollama|vllm|lmstudio|lm-studio|llama\.cpp|local)\b""")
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
data class AccountBackendQuota(
    val label: String? = null,
    val text: String? = null,
    val utilization: Double? = null,
    val balance: Double? = null,
    val currency: String? = null,
    val at: Long? = null,
)

@Serializable
data class AccountQuota(
    val unified5h: Double? = null,
    val unified7d: Double? = null,
    val unified5hReset: Long? = null,
    val unified7dReset: Long? = null,
    val unifiedStatus: String? = null,
    val backend: AccountBackendQuota? = null,
)

data class ApiKeyPresetOption(
    val id: String,
    val label: String,
    val provider: String,
    val upstream: String,
    val authMode: String,
    val defaultModel: String,
    val quotaUrl: String? = null,
    val isLocal: Boolean = false,
    val requiresApiKey: Boolean = true,
) {
    companion object {
        val BUILT_IN: List<ApiKeyPresetOption> = listOf(
            ApiKeyPresetOption(
                id = "miraiapi",
                label = "MiraiAPI",
                provider = "anthropic",
                upstream = "https://api.miraiapi.com",
                authMode = "bearer",
                defaultModel = "deepseek-v4.1-flash-1214",
                quotaUrl = "https://miraiapi.com/usage/",
            ),
            ApiKeyPresetOption(
                id = "mwapi",
                label = "MWAPI",
                provider = "anthropic",
                upstream = "https://api.mwapi.dev",
                authMode = "bearer",
                defaultModel = "claude-sonnet-5",
                quotaUrl = "https://api.mwapi.dev/usage",
            ),
            ApiKeyPresetOption(
                id = "deepseek",
                label = "DeepSeek",
                provider = "anthropic",
                upstream = "https://api.deepseek.com/anthropic",
                authMode = "bearer",
                defaultModel = "deepseek-chat",
                quotaUrl = "https://platform.deepseek.com/usage",
            ),
            ApiKeyPresetOption(
                id = "openrouter",
                label = "OpenRouter",
                provider = "codex",
                upstream = "https://openrouter.ai/api",
                authMode = "bearer",
                defaultModel = "anthropic/claude-sonnet-4",
                quotaUrl = "https://openrouter.ai/credits",
            ),
            ApiKeyPresetOption(
                id = "grok",
                label = "Grok (xAI)",
                provider = "codex",
                upstream = "https://api.x.ai",
                authMode = "bearer",
                defaultModel = "grok-4-1-fast-non-reasoning",
            ),
            ApiKeyPresetOption(
                id = "groq",
                label = "Groq",
                provider = "codex",
                upstream = "https://api.groq.com/openai",
                authMode = "bearer",
                defaultModel = "llama-3.3-70b-versatile",
            ),
            ApiKeyPresetOption(
                id = "cerebras",
                label = "Cerebras",
                provider = "codex",
                upstream = "https://api.cerebras.ai",
                authMode = "bearer",
                defaultModel = "llama-3.3-70b",
            ),
            ApiKeyPresetOption(
                id = "ollama",
                label = "Ollama (Local / LAN)",
                provider = "codex",
                upstream = "http://127.0.0.1:11434",
                authMode = "bearer",
                defaultModel = "qwen2.5-coder:32b",
                isLocal = true,
                requiresApiKey = false,
            ),
            ApiKeyPresetOption(
                id = "vllm",
                label = "vLLM (Local / LAN)",
                provider = "codex",
                upstream = "http://127.0.0.1:8000",
                authMode = "bearer",
                defaultModel = "default",
                isLocal = true,
                requiresApiKey = false,
            ),
            ApiKeyPresetOption(
                id = "lmstudio",
                label = "LM Studio (Local / LAN)",
                provider = "codex",
                upstream = "http://127.0.0.1:1234",
                authMode = "bearer",
                defaultModel = "local-model",
                isLocal = true,
                requiresApiKey = false,
            ),
        )
    }
}

@Serializable
data class ApiKeyAccountResponse(
    val ok: Boolean = false,
    val account: String? = null,
    val oldName: String? = null,
    val id: String? = null,
    val provider: String? = null,
    val preset: String? = null,
    val defaultModel: String? = null,
    val upstream: String? = null,
    val quotaUrl: String? = null,
    val error: String? = null,
)

@Serializable
data class ClientGroupEntry(
    val name: String = "",
    val clients: List<String> = emptyList(),
    val accountIds: List<String> = emptyList(),
)

@Serializable
data class AccountAccessResponse(
    val ok: Boolean = false,
    val restricted: Boolean = false,
    val allowedClients: List<String>? = null,
    val allowedClientGroups: List<String>? = null,
    val clients: List<String> = emptyList(),
    val groups: List<ClientGroupEntry> = emptyList(),
    val error: String? = null,
)

@Serializable
data class ClientGroupAccountSummary(
    val id: String = "",
    val name: String = "",
    val provider: String = "anthropic",
    val restricted: Boolean = false,
    val allowedClientsCount: Int = 0,
    val allowedClientGroups: List<String> = emptyList(),
)

@Serializable
data class ClientGroupsResponse(
    val ok: Boolean = false,
    val groups: List<ClientGroupEntry> = emptyList(),
    val clients: List<String> = emptyList(),
    val accounts: List<ClientGroupAccountSummary> = emptyList(),
    val error: String? = null,
)

@Serializable
data class ClientGroupSaveResponse(
    val ok: Boolean = false,
    val group: ClientGroupEntry? = null,
    val deleted: String? = null,
    val error: String? = null,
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
    val byClient: Map<String, AccountAttributionStats> = emptyMap(),
    val byModel: Map<String, AccountAttributionStats> = emptyMap(),
)

@Serializable
data class AccountAttributionStats(
    val requests: Long = 0,
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val cacheReadTokens: Long = 0,
    val cacheCreationTokens: Long = 0,
    val totalTokens: Long = 0,
    val lastAt: Long? = null,
    val lastUsed: String? = null,
    val lastIp: String? = null,
    val host: String? = null,
    val userAgent: String? = null,
    val processName: String? = null,
    val pid: Int? = null,
    val source: String? = null,
    val sources: Map<String, AccountSourceStats> = emptyMap(),
)

@Serializable
data class AccountSourceStats(
    val requests: Long = 0,
    val tokens: Long = 0,
    val ip: String? = null,
    val host: String? = null,
    val userAgent: String? = null,
    val processName: String? = null,
    val pid: Int? = null,
)

@Serializable
data class AccountBurnRate(
    @SerialName("tokPerMin") val tokensPerMin: Long = 0,
    @SerialName("reqPerMin") val requestsPerMin: Double = 0.0,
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
    val queue: List<AgyQueueAccount> = emptyList(),
    val visible: Boolean = true,
)

@Serializable
data class AgyQueueAccount(
    val accountId: String = "",
    val queued: Int = 0,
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
    val usage: AgyUsage? = null,
    val busy: Int = 0,
    val activeLeases: List<AgyLease> = emptyList(),
    val burnRate: Map<String, AccountBurnRate> = emptyMap(),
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
data class AgyUsage(
    val models: List<AgyModelUsage> = emptyList(),
    val updatedAt: Long? = null,
)

@Serializable
data class AgyModelUsage(
    val id: String? = null,
    val label: String? = null,
    val remaining: Double? = null,
    val resetAt: Long? = null,
)

@Serializable
data class AgyLease(
    val client: String = "",
    val at: Long? = null,
    val ip: String? = null,
    val host: String? = null,
    val userAgent: String? = null,
    val processName: String? = null,
    val pid: Int? = null,
)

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
    val groupId: String? = null,
    val source: String? = null,
    val observedAt: Long? = null,
    val stale: Boolean? = null,
)

@Serializable
data class AgyStats(
    val requests: Long = 0,
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val lastAt: Long? = null,
    val byClient: Map<String, AccountAttributionStats> = emptyMap(),
    val byModel: Map<String, AccountAttributionStats> = emptyMap(),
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
    val status: Int? = null,
    val ip: String? = null,
    val host: String? = null,
    val userAgent: String? = null,
    val processName: String? = null,
    val pid: Int? = null,
    val source: String? = null,
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val summary: String? = null,
    val retryAt: Long? = null,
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
data class ChatModelCatalog(val data: List<ChatModel>)

@Serializable
data class ChatModel(
    val id: String,
    val provider: String = "",
    val name: String? = null,
    val visibility: String? = null,
) {
    val displayName: String get() = name?.takeIf { it.isNotBlank() } ?: id
}

@Serializable
data class TestChatRequest(
    val provider: String,
    val account: String? = null,
    val model: String? = null,
    val message: String,
    val effort: String? = null,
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

data class InspectorAccountFilter(val id: String, val name: String, val provider: String) {
    fun matches(event: InspectorEvent): Boolean =
        provider.equals(event.provider, ignoreCase = true) &&
            if (id.isNotBlank() && !event.accountId.isNullOrBlank()) {
                id.equals(event.accountId, ignoreCase = true)
            } else {
                name.isNotBlank() && name.equals(event.account, ignoreCase = true)
            }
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

@Serializable
data class MuseAccountsResponse(
    val ok: Boolean = true,
    val enabled: Boolean = false,
    val transport: String = "browser-bridge",
    val defaultRegion: String = "direct",
    val regions: Map<String, MuseRegionStatus> = emptyMap(),
    val bridgeBusy: Boolean = false,
    val bridgeBusyOp: String? = null,
    val bridgeBusyAccount: String? = null,
    val bridgeBusySource: String? = null,
    val bridgeManualQueued: Boolean = false,
    val serverAutoRenewSupported: Boolean? = null,
    val summary: MuseSummary? = null,
    val accounts: List<MuseAccount> = emptyList(),
)

@Serializable
data class MuseRegionStatus(
    val regionId: String = "",
    val label: String? = null,
    val ok: Boolean = false,
    val mode: String? = null,
    val ip: String? = null,
    val country: String? = null,
    val city: String? = null,
    val reason: String? = null,
    val verifiedAt: String? = null,
    val stale: Boolean = false,
)

@Serializable
data class MuseSummary(
    val total: Int = 0,
    val enabled: Int = 0,
    val healthy: Int = 0,
    val tokenLimited: Int = 0,
    val loginRequired: Int = 0,
    val awaitingApproval: Int = 0,
    val vpnUnavailable: Int = 0,
    val vpnTotalRegions: Int = 0,
    val vpnHealthyRegions: Int = 0,
)

@Serializable
data class MuseUsage(
    val plan: String? = null,
    val weeklyUsedPct: Int? = null,
    val weeklyResetsText: String? = null,
    val resetDatePassed: Boolean = false,
    val additionalUsedPct: Int? = null,
    val additionalRemainingText: String? = null,
    val additionalNeverExpires: Boolean = false,
    val checkedAt: String? = null,
)

@Serializable
data class MuseUsageCheck(
    val at: String? = null,
    val result: String? = null,
    val automatic: Boolean = false,
)

@Serializable
data class MuseAccountEgress(
    val ok: Boolean = false,
    val mode: String? = null,
    val country: String? = null,
    val ip: String? = null,
    val reason: String? = null,
    val checkedAt: String? = null,
)

@Serializable
data class MuseAccount(
    val name: String = "",
    val label: String? = null,
    val email: String? = null,
    val vpnRegion: String = "direct",
    val exchangeDir: String? = null,
    val batchPrefix: String? = null,
    val transport: String? = null,
    val enabled: Boolean = true,
    val hasSession: Boolean = false,
    val vmAuthExpiresAt: String? = null,
    val vmAuthExpiringSoon: Boolean = false,
    val hasPassword: Boolean = false,
    val hasMuseCodeAuth: Boolean = false,
    val museCodeConnected: Boolean = false,
    val museCodeUpdatedAt: String? = null,
    val museCodeKeyExpiresAt: String? = null,
    val museCodeTier: String? = null,
    val state: String = "login_required",
    val tokenLimitReportedAt: String? = null,
    val tokenLimitResetAt: String? = null,
    val tokenLimitResetDatePassed: Boolean = false,
    val tokenLimitReason: String? = null,
    val awaitingApproval: Boolean = false,
    val approvalType: String? = null,
    val approvalPrompt: String? = null,
    val autoApproveDriveTools: Boolean = true,
    val autoApprovalCount: Int = 0,
    val lastAutoApprovalAt: String? = null,
    val usage: MuseUsage? = null,
    val lastUsageCheck: MuseUsageCheck? = null,
    val googleDriveConnected: Boolean? = null,
    val googleDriveEmail: String? = null,
    val connectedApps: List<String> = emptyList(),
    val connectorsCheckedAt: String? = null,
    val defaultThreadId: String? = null,
    val sessionUpdatedAt: String? = null,
    val lastActivityAt: String? = null,
    val lastReplyAt: String? = null,
    val lastReply: String? = null,
    val lastCheckedAt: String? = null,
    val lastError: String? = null,
    val sendCount: Int = 0,
    val activeInflight: Int = 0,
    val egress: MuseAccountEgress? = null,
) {
    val hasAnyAuth: Boolean
        get() = hasSession || museCodeConnected || hasMuseCodeAuth

    val displayLogin: String
        get() = email?.takeIf { it.isNotBlank() } ?: name

    val hasProblem: Boolean
        get() = enabled && (
            state in PROBLEM_STATES ||
                awaitingApproval ||
                googleDriveConnected == false ||
                (egress != null && !egress.ok && vpnRegion != "direct")
            )

    companion object {
        val PROBLEM_STATES = setOf(
            "login_required",
            "token_limited",
            "awaiting_approval",
            "vpn_unavailable",
            "error",
        )
    }
}

@Serializable
data class MuseAccountActionResponse(
    val ok: Boolean = false,
    val account: MuseAccount? = null,
    val renamedFrom: String? = null,
    val deleted: String? = null,
    val error: String? = null,
)

@Serializable
data class MuseProbeResult(
    val state: String = "error",
    val detail: String? = null,
    val tokenLimited: Boolean = false,
    val tokenLimitResetAt: String? = null,
    val tokenLimitReason: String? = null,
    val awaitingApproval: Boolean = false,
    val approvalType: String? = null,
    val approvalPrompt: String? = null,
    val usage: MuseUsage? = null,
    val googleDriveConnected: Boolean? = null,
    val connectedApps: List<String> = emptyList(),
    val egressIp: String? = null,
    val egressCountry: String? = null,
)

@Serializable
data class MuseCheckResponse(
    val ok: Boolean = false,
    val account: MuseAccount? = null,
    val probe: MuseProbeResult? = null,
    val error: String? = null,
    val detail: String? = null,
)

@Serializable
data class MuseCheckAllResponse(
    val ok: Boolean = false,
    val total: Int = 0,
    val succeeded: Int = 0,
    val failed: Int = 0,
    val error: String? = null,
)

@Serializable
data class MuseSendResponse(
    val ok: Boolean = false,
    val account: String? = null,
    val vpnRegion: String? = null,
    val state: String? = null,
    val reply: String? = null,
    val replyText: String? = null,
    val tokenLimited: Boolean = false,
    val tokenLimitResetAt: String? = null,
    val tokenLimitReason: String? = null,
    val awaitingApproval: Boolean = false,
    val approvalType: String? = null,
    val approvalPrompt: String? = null,
    val egressIp: String? = null,
    val egressCountry: String? = null,
    val latencyMs: Long? = null,
    val error: String? = null,
) {
    val displayReply: String
        get() = reply?.takeIf { it.isNotBlank() }
            ?: replyText?.takeIf { it.isNotBlank() && it != "dispatched" }
            ?: if (ok) "Wysłano do Muse" else (error ?: "Błąd wysyłki")
}

@Serializable
data class MuseBroadcastResponse(
    val ok: Boolean = false,
    val total: Int = 0,
    val succeeded: Int = 0,
    val failed: Int = 0,
    val error: String? = null,
)

@Serializable
data class MuseLoginStartResponse(
    val ok: Boolean = false,
    val account: String? = null,
    val sessionId: String? = null,
    val novncUrl: String? = null,
    val expiresAt: String? = null,
    val regionId: String? = null,
    val egressIp: String? = null,
    val egressCountry: String? = null,
    val error: String? = null,
)

@Serializable
data class MusePasswordRevealResponse(
    val ok: Boolean = false,
    val account: String? = null,
    val password: String? = null,
    val error: String? = null,
)

@Serializable
data class MuseImportedSessionStats(
    val cookieCount: Int = 0,
    val museCookieCount: Int = 0,
    val strippedOtherDomains: Int = 0,
)

@Serializable
data class MuseImportSessionResponse(
    val ok: Boolean = false,
    val account: MuseAccount? = null,
    val imported: MuseImportedSessionStats? = null,
    val probe: MuseProbeResult? = null,
    val error: String? = null,
)

@Serializable
data class MuseOauthStartResponse(
    val ok: Boolean = false,
    val account: String? = null,
    val flowId: String? = null,
    val userCode: String? = null,
    val verificationUri: String? = null,
    val verificationUriComplete: String? = null,
    val expiresInSec: Int? = null,
    val intervalSec: Int? = null,
    val expiresAt: String? = null,
    val error: String? = null,
)

@Serializable
data class MuseOauthPollResponse(
    val ok: Boolean = false,
    val status: String? = null,
    val intervalSec: Int? = null,
    val slowDown: Boolean = false,
    val account: MuseAccount? = null,
    val minted: Boolean = false,
    val mintWarning: String? = null,
    val models: List<String> = emptyList(),
    val error: String? = null,
)

@Serializable
data class MuseOauthRefreshResponse(
    val ok: Boolean = false,
    val account: MuseAccount? = null,
    val authExpired: Boolean = false,
    val modelsOk: Boolean = false,
    val models: List<String> = emptyList(),
    val modelsError: String? = null,
    val error: String? = null,
)

@Serializable
data class MuseDriveCheckResult(
    val connected: Boolean? = null,
    val email: String? = null,
    val reply: String? = null,
)

@Serializable
data class MuseCheckDriveResponse(
    val ok: Boolean = false,
    val account: MuseAccount? = null,
    val driveCheck: MuseDriveCheckResult? = null,
    val error: String? = null,
    val detail: String? = null,
)

@Serializable
data class MuseRenewAccountResponse(
    val ok: Boolean = false,
    val renewed: Boolean = false,
    val recoveredWithoutOtp: Boolean = false,
    val account: MuseAccount? = null,
    val state: String? = null,
    val error: String? = null,
    val detail: String? = null,
)

@Serializable
data class MuseRenewExpiredResponse(
    val ok: Boolean = false,
    val started: Boolean = false,
    val async: Boolean = false,
    val total: Int = 0,
    val renewed: Int = 0,
    val failed: Int = 0,
    val error: String? = null,
)
