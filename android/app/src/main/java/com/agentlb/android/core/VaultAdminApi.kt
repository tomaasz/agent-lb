package com.agentlb.android.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.io.IOException

@Serializable
internal data class VaultConfig(
    val enabled: Boolean = false,
    val mode: String = "cli",
    val vaults: List<String> = emptyList(),
    val tag: String? = null,
    val opBinary: String = "op",
    val allowPrivateConnect: Boolean = false,
    val connectUrl: String? = null,
    val connectUrlSource: String? = null,
    val serviceAccountTokenSource: String? = null,
    val connectTokenSource: String? = null,
    val timeoutMs: Int = 15_000,
    val maxItems: Int = 100,
)

@Serializable
internal data class VaultConfigResponse(
    val ok: Boolean,
    val config: VaultConfig,
    val cli: VaultCliStatus? = null,
)

@Serializable
internal data class VaultCliStatus(
    val available: Boolean,
    val version: String? = null,
)

@Serializable
internal data class VaultConnectionResponse(
    val ok: Boolean,
    val vaults: List<VaultReference> = emptyList(),
)

@Serializable
internal data class VaultReference(val id: String, val name: String = "")

@Serializable
internal data class VaultDiscoveryResponse(
    val ok: Boolean,
    val probed: Boolean = false,
    val scannedVaults: List<VaultReference> = emptyList(),
    val counts: VaultCounts = VaultCounts(),
    val candidates: List<VaultCandidate> = emptyList(),
)

@Serializable
internal data class VaultCounts(
    val total: Int = 0,
    val recommended: Int = 0,
    @SerialName("update_recommended") val updateRecommended: Int = 0,
    @SerialName("needs_oauth") val needsOauth: Int = 0,
    @SerialName("already_in_pool") val alreadyInPool: Int = 0,
    @SerialName("quota_limited") val quotaLimited: Int = 0,
    val invalid: Int = 0,
)

@Serializable
internal data class VaultCandidate(
    val itemId: String,
    val vaultId: String? = null,
    val vaultName: String? = null,
    val title: String = "",
    val email: String? = null,
    val provider: String = "unknown",
    val credentialKind: String = "unknown",
    val recommendation: String,
    val reasons: List<String> = emptyList(),
    val action: String? = null,
    val canDirectImport: Boolean = false,
    val poolMatch: VaultPoolMatch? = null,
    val probeResult: VaultProbeResult? = null,
) {
    val canImport: Boolean
        get() = itemId.isNotBlank() && canDirectImport &&
            recommendation in setOf("recommended", "update_recommended", "quota_limited")

    val displayName: String
        get() = title.ifBlank { email ?: itemId }
}

@Serializable
internal data class VaultPoolMatch(val accountName: String? = null)

@Serializable
internal data class VaultProbeResult(
    val tested: Boolean = false,
    val ok: Boolean = false,
    val status: Int? = null,
    val reason: String? = null,
)

@Serializable
internal data class VaultImportResponse(
    val ok: Boolean,
    val action: String,
    val account: VaultImportedAccount,
)

@Serializable
internal data class VaultImportedAccount(val name: String)

internal suspend fun AgentLbApiClient.fetchVaultConfig(server: ServerConfig): VaultConfigResponse =
    json.decodeFromString<VaultConfigResponse>(
        executeAdminRequest(server, "/agent-lb/api/vault/config"),
    ).also { ensureVaultSuccess(it.ok) }

internal suspend fun AgentLbApiClient.saveVaultConfig(
    server: ServerConfig,
    config: VaultConfig,
    token: String = "",
    useEnvironmentToken: Boolean = false,
): VaultConfigResponse = json.decodeFromString<VaultConfigResponse>(
    executeAdminRequest(
        server,
        "/agent-lb/api/vault/config",
        vaultConfigPayload(server, config, token, useEnvironmentToken),
    ),
).also { ensureVaultSuccess(it.ok) }

internal suspend fun AgentLbApiClient.testVaultConnection(
    server: ServerConfig,
    config: VaultConfig,
    token: String = "",
    useEnvironmentToken: Boolean = false,
): VaultConnectionResponse = json.decodeFromString<VaultConnectionResponse>(
    executeAdminRequest(
        server,
        "/agent-lb/api/vault/test-connection",
        vaultConfigPayload(server, config, token, useEnvironmentToken),
        timeoutSeconds = 70,
    ),
).also { ensureVaultSuccess(it.ok) }

internal suspend fun AgentLbApiClient.discoverVault(
    server: ServerConfig,
    probe: Boolean = false,
): VaultDiscoveryResponse = json.decodeFromString<VaultDiscoveryResponse>(
    executeAdminRequest(
        server,
        "/agent-lb/api/vault/discover",
        buildJsonObject { put("probe", JsonPrimitive(probe)) },
        timeoutSeconds = if (probe) 300 else 180,
    ),
).also { ensureVaultSuccess(it.ok) }

internal suspend fun AgentLbApiClient.importVaultItem(
    server: ServerConfig,
    candidate: VaultCandidate,
): VaultImportResponse {
    require(candidate.canImport)
    val payload = buildJsonObject {
        put("itemId", JsonPrimitive(candidate.itemId))
        put("vaultId", candidate.vaultId?.let(::JsonPrimitive) ?: JsonNull)
    }
    return json.decodeFromString<VaultImportResponse>(
        executeAdminRequest(server, "/agent-lb/api/vault/import", payload, timeoutSeconds = 90),
    ).also { ensureVaultSuccess(it.ok) }
}

internal fun ServerConfig.canSendVaultToken(): Boolean =
    runCatching { AgentLbApiClient.normalizeBaseUrl(baseUrl).toHttpUrlOrNull()?.isHttps == true }
        .getOrDefault(false)

private fun vaultConfigPayload(
    server: ServerConfig,
    config: VaultConfig,
    token: String,
    useEnvironmentToken: Boolean,
): JsonObject {
    val replacement = token.trim()
    require(replacement.isEmpty() || server.canSendVaultToken()) {
        "Do wysłania tokenu 1Password wymagany jest adres HTTPS serwera Agent LB."
    }
    require(!useEnvironmentToken || replacement.isEmpty()) {
        "Nie można jednocześnie podać nowego tokenu i wybrać tokenu ze środowiska serwera."
    }
    config.connectUrl?.let { raw ->
        val url = raw.toHttpUrlOrNull()
        require(url != null && url.username.isEmpty() && url.password.isEmpty() &&
            url.query == null && url.fragment == null) {
            "Nieprawidłowy adres serwera 1Password Connect (użyj pełnego URL bez danych logowania, parametrów i fragmentu)."
        }
    }
    return buildJsonObject {
        put("enabled", JsonPrimitive(config.enabled))
        put("provider", JsonPrimitive("1password"))
        put("mode", JsonPrimitive(config.mode))
        put("vaults", JsonArray(config.vaults.map(::JsonPrimitive)))
        put("tag", config.tag?.let(::JsonPrimitive) ?: JsonNull)
        put("opBinary", JsonPrimitive(config.opBinary))
        put("connectUrl", config.connectUrl?.let(::JsonPrimitive) ?: JsonNull)
        put("allowPrivateConnect", JsonPrimitive(config.allowPrivateConnect))
        put("timeoutMs", JsonPrimitive(config.timeoutMs))
        put("maxItems", JsonPrimitive(config.maxItems))
        if (replacement.isNotEmpty()) {
            val key = if (config.mode == "connect") "connectToken" else "serviceAccountToken"
            put(key, JsonPrimitive(replacement))
        }
        if (useEnvironmentToken) {
            val key = if (config.mode == "connect") "clearConnectToken" else "clearServiceAccountToken"
            put(key, JsonPrimitive(true))
        }
    }
}

private fun ensureVaultSuccess(success: Boolean) {
    if (!success) throw IOException("Operacja 1Password nie powiodła się")
}
