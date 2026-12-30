package com.agentlb.android.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

class AgentLbApiException(
    val httpStatus: Int,
    override val message: String,
) : IOException(message)

class AgentLbApiClient(
    private val httpClient: OkHttpClient = defaultHttpClient(),
) {
    val json: Json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        explicitNulls = false
    }

    suspend fun verifyConnection(config: ServerConfig): StatusResponse =
        fetchStatus(config)

    suspend fun fetchStatus(config: ServerConfig): StatusResponse {
        val body = executeGet(config, "/api/status?compact=1")
        return json.decodeFromString(body)
    }

    suspend fun fetchAgyAccounts(config: ServerConfig): AgyAccountsResponse {
        val body = executeGet(config, "/agent-lb/api/agy/accounts")
        return json.decodeFromString(body)
    }

    suspend fun fetchMuseAccounts(config: ServerConfig): MuseAccountsResponse {
        val body = executeGet(config, "/api/muse/accounts")
        return json.decodeFromString(body)
    }

    suspend fun addMuseAccount(
        config: ServerConfig,
        name: String,
        email: String? = null,
        password: String? = null,
        vpnRegion: String? = null,
        exchangeDir: String? = null,
        autoApproveDriveTools: Boolean = true,
    ): MuseAccountActionResponse {
        val payload = buildJsonObject {
            put("name", JsonPrimitive(name.trim()))
            if (!email.isNullOrBlank()) put("email", JsonPrimitive(email.trim()))
            if (!password.isNullOrEmpty()) put("password", JsonPrimitive(password))
            if (!vpnRegion.isNullOrBlank()) put("vpnRegion", JsonPrimitive(vpnRegion.trim()))
            if (!exchangeDir.isNullOrBlank()) put("exchangeDir", JsonPrimitive(exchangeDir.trim()))
            put("autoApproveDriveTools", JsonPrimitive(autoApproveDriveTools))
        }
        val raw = executePost(config, "/api/muse/accounts", payload.toString(), timeoutSeconds = 30)
        return json.decodeFromString(raw)
    }

    suspend fun updateMuseAccount(
        config: ServerConfig,
        name: String,
        newName: String? = null,
        email: String? = null,
        clearEmail: Boolean = false,
        password: String? = null,
        clearPassword: Boolean = false,
        enabled: Boolean? = null,
        vpnRegion: String? = null,
        exchangeDir: String? = null,
        autoApproveDriveTools: Boolean? = null,
    ): MuseAccountActionResponse {
        val payload = buildJsonObject {
            if (!newName.isNullOrBlank()) put("newName", JsonPrimitive(newName.trim()))
            if (clearEmail) {
                put("email", JsonNull)
            } else if (email != null) {
                put("email", JsonPrimitive(email.trim()))
            }
            if (clearPassword) {
                put("password", JsonNull)
            } else if (!password.isNullOrEmpty()) {
                put("password", JsonPrimitive(password))
            }
            if (enabled != null) put("enabled", JsonPrimitive(enabled))
            if (!vpnRegion.isNullOrBlank()) put("vpnRegion", JsonPrimitive(vpnRegion.trim()))
            if (exchangeDir != null) put("exchangeDir", JsonPrimitive(exchangeDir.trim()))
            if (autoApproveDriveTools != null) put("autoApproveDriveTools", JsonPrimitive(autoApproveDriveTools))
        }
        val raw = executePatch(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}",
            payload.toString(),
            timeoutSeconds = 30,
        )
        return json.decodeFromString(raw)
    }

    suspend fun revealMusePassword(config: ServerConfig, name: String): MusePasswordRevealResponse {
        val raw = executePost(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/password/reveal",
            "{}",
            timeoutSeconds = 20,
        )
        return json.decodeFromString(raw)
    }

    suspend fun importMuseSession(
        config: ServerConfig,
        name: String,
        rawJsonPayload: String,
        verify: Boolean = true,
    ): MuseImportSessionResponse {
        val parsed = json.parseToJsonElement(rawJsonPayload.trim())
        val payload = buildJsonObject {
            if (parsed is kotlinx.serialization.json.JsonArray) {
                put("cookies", parsed)
            } else if (parsed is kotlinx.serialization.json.JsonObject) {
                parsed.forEach { (k, v) -> put(k, v) }
            } else {
                throw IllegalArgumentException("Oczekiwano tablicy cookies lub obiektu JSON storageState")
            }
            put("verify", JsonPrimitive(verify))
        }
        val raw = executePost(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/import-session",
            payload.toString(),
            timeoutSeconds = 90,
        )
        return json.decodeFromString(raw)
    }

    suspend fun startMuseOauth(config: ServerConfig, name: String): MuseOauthStartResponse {
        val raw = executePost(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/oauth/start",
            "{}",
            timeoutSeconds = 30,
        )
        return json.decodeFromString(raw)
    }

    suspend fun pollMuseOauth(config: ServerConfig, name: String, flowId: String): MuseOauthPollResponse {
        val payload = buildJsonObject {
            put("flowId", JsonPrimitive(flowId.trim()))
        }
        val raw = executePost(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/oauth/poll",
            payload.toString(),
            timeoutSeconds = 25,
        )
        return json.decodeFromString(raw)
    }

    suspend fun cancelMuseOauth(config: ServerConfig, name: String, flowId: String): BasicActionResponse {
        val payload = buildJsonObject {
            put("flowId", JsonPrimitive(flowId.trim()))
        }
        return postJson(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/oauth/cancel",
            payload,
            timeoutSeconds = 20,
        )
    }

    suspend fun refreshMuseOauth(config: ServerConfig, name: String): MuseOauthRefreshResponse {
        val raw = executePost(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/oauth/refresh",
            "{}",
            timeoutSeconds = 30,
        )
        return json.decodeFromString(raw)
    }

    suspend fun deleteMuseAccount(config: ServerConfig, name: String): MuseAccountActionResponse {
        val raw = executeDelete(config, "/api/muse/accounts/${encodePathSegment(name)}", timeoutSeconds = 30)
        return json.decodeFromString(raw)
    }

    suspend fun checkMuseAccount(
        config: ServerConfig,
        name: String,
        includeUsage: Boolean = true,
        autoApprove: Boolean = false,
    ): MuseCheckResponse {
        val payload = buildJsonObject {
            put("includeUsage", JsonPrimitive(includeUsage))
            if (autoApprove) put("autoApprove", JsonPrimitive(true))
        }
        val raw = executePost(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/check",
            payload.toString(),
            timeoutSeconds = 130,
        )
        return json.decodeFromString(raw)
    }

    suspend fun checkMuseDrive(
        config: ServerConfig,
        name: String,
    ): MuseCheckDriveResponse {
        val raw = executePost(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/check-drive",
            "{}",
            timeoutSeconds = 130,
        )
        return json.decodeFromString(raw)
    }

    suspend fun renewMuseAccount(
        config: ServerConfig,
        name: String,
    ): MuseRenewAccountResponse {
        val raw = try {
            executePost(
                config,
                "/api/muse/accounts/${encodePathSegment(name)}/renew",
                "{}",
                timeoutSeconds = 180,
            )
        } catch (e: AgentLbApiException) {
            if (e.httpStatus == 404) {
                throw AgentLbApiException(
                    404,
                    "Ten serwer nie obsługuje jeszcze automatycznego odnawiania sesji Muse",
                )
            }
            throw e
        }
        return json.decodeFromString(raw)
    }

    suspend fun renewExpiredMuseAccounts(
        config: ServerConfig,
        async: Boolean = true,
    ): MuseRenewExpiredResponse {
        val payload = buildJsonObject {
            put("async", JsonPrimitive(async))
        }
        val raw = try {
            executePost(
                config,
                "/api/muse/renew-expired",
                payload.toString(),
                timeoutSeconds = if (async) 60 else 240,
            )
        } catch (e: AgentLbApiException) {
            if (e.httpStatus == 404) {
                throw AgentLbApiException(
                    404,
                    "Ten serwer nie obsługuje jeszcze automatycznego odnawiania sesji Muse",
                )
            }
            throw e
        }
        return json.decodeFromString(raw)
    }

    suspend fun checkAllMuseAccounts(config: ServerConfig): MuseCheckAllResponse {
        val raw = executePost(config, "/api/muse/check-all", "{}", timeoutSeconds = 240)
        return json.decodeFromString(raw)
    }

    suspend fun sendMuseMessage(
        config: ServerConfig,
        accountName: String?,
        prompt: String,
    ): MuseSendResponse {
        val payload = buildJsonObject {
            put("prompt", JsonPrimitive(prompt.trim()))
        }
        val path = if (accountName.isNullOrBlank()) {
            "/api/muse/send"
        } else {
            "/api/muse/accounts/${encodePathSegment(accountName)}/send"
        }
        val raw = executePost(config, path, payload.toString(), timeoutSeconds = 135)
        return json.decodeFromString(raw)
    }

    suspend fun broadcastMuseMessage(
        config: ServerConfig,
        prompt: String,
    ): MuseBroadcastResponse {
        val payload = buildJsonObject {
            put("prompt", JsonPrimitive(prompt.trim()))
        }
        val raw = executePost(config, "/api/muse/broadcast", payload.toString(), timeoutSeconds = 240)
        return json.decodeFromString(raw)
    }

    suspend fun setMuseTokenLimit(
        config: ServerConfig,
        name: String,
        action: String,
        reason: String? = null,
    ): MuseAccountActionResponse {
        val payload = buildJsonObject {
            put("action", JsonPrimitive(action))
            if (!reason.isNullOrBlank()) put("reason", JsonPrimitive(reason.trim()))
        }
        val raw = executePost(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/token-limit",
            payload.toString(),
            timeoutSeconds = 30,
        )
        return json.decodeFromString(raw)
    }

    suspend fun startMuseLoginSession(config: ServerConfig, name: String): MuseLoginStartResponse {
        val raw = executePost(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/login-session",
            "{}",
            timeoutSeconds = 120,
        )
        return json.decodeFromString(raw)
    }

    suspend fun completeMuseLoginSession(
        config: ServerConfig,
        name: String,
        sessionId: String,
    ): MuseAccountActionResponse {
        val payload = buildJsonObject {
            put("sessionId", JsonPrimitive(sessionId.trim()))
        }
        val raw = executePost(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/login-session/complete",
            payload.toString(),
            timeoutSeconds = 45,
        )
        return json.decodeFromString(raw)
    }

    suspend fun cancelMuseLoginSession(
        config: ServerConfig,
        name: String,
        sessionId: String,
    ): BasicActionResponse {
        val payload = buildJsonObject {
            put("sessionId", JsonPrimitive(sessionId.trim()))
        }
        return postJson(
            config,
            "/api/muse/accounts/${encodePathSegment(name)}/login-session/cancel",
            payload,
            timeoutSeconds = 20,
        )
    }

    suspend fun fetchChatModels(config: ServerConfig): List<ChatModel> =
        json.decodeFromString<ChatModelCatalog>(executeAdminRequest(config, "/v1/models")).data

    suspend fun fetchAlerts(config: ServerConfig): AlertsResponse {
        val body = executeGet(config, "/api/alerts")
        return json.decodeFromString(body)
    }

    suspend fun fetchFleetCapacity(config: ServerConfig): FleetCapacity {
        val body = executeGet(config, "/api/fleet/capacity")
        return parseFleetCapacity(body)
    }

    suspend fun fetchPromptCacheSummary(config: ServerConfig): PromptCacheSummary {
        val body = executeGet(config, "/api/analytics?range=24h")
        return parsePromptCacheSummary(body)
    }

    suspend fun fetchSessionRole(config: ServerConfig): String? = try {
        val body = executeGet(config, "/api/auth/verify")
        val role = runCatching {
            json.parseToJsonElement(body).jsonObject["role"]?.jsonPrimitive?.contentOrNull
        }.getOrNull()
        role?.takeIf { it == "admin" || it == "operator" }
    } catch (_: Exception) {
        null
    }

    suspend fun fetchInspectorRequests(
        config: ServerConfig,
        limit: Int = 80,
        failoverOnly: Boolean = false,
        statusClass: String? = null,
        provider: String? = null,
        account: String? = null,
    ): InspectorResponse {
        val path = buildInspectorRequestsPath(
            limit = limit,
            failoverOnly = failoverOnly,
            statusClass = statusClass,
            provider = provider,
            account = account,
        )
        val body = executeGet(config, path)
        return json.decodeFromString(body)
    }

    suspend fun togglePoolAccount(
        config: ServerConfig,
        accountIdOrName: String,
        disabled: Boolean,
    ): BasicActionResponse {
        val payload = buildJsonObject {
            put("id", JsonPrimitive(accountIdOrName))
            put("disabled", JsonPrimitive(disabled))
        }
        return postJson(config, "/api/accounts/toggle", payload)
    }

    suspend fun setPoolAccountPriority(
        config: ServerConfig,
        accountIdOrName: String,
        priority: Int,
    ): BasicActionResponse {
        val payload = buildJsonObject {
            put("account", JsonPrimitive(accountIdOrName))
            put("priority", JsonPrimitive(priority))
        }
        return postJson(config, "/api/accounts/priority", payload)
    }

    suspend fun resetCircuitBreaker(
        config: ServerConfig,
        accountIdOrName: String,
    ): BasicActionResponse {
        val payload = buildJsonObject {
            put("action", JsonPrimitive("reset-cb"))
            put(
                "accounts",
                buildJsonArray {
                    add(JsonPrimitive(accountIdOrName))
                },
            )
        }
        return postJson(config, "/api/accounts/bulk", payload)
    }

    suspend fun probePoolAccount(
        config: ServerConfig,
        accountName: String,
    ): BasicActionResponse {
        val payload = buildJsonObject {
            put("account", JsonPrimitive(accountName))
        }
        return postJson(config, "/api/accounts/probe-single", payload)
    }

    suspend fun addApiKeyAccount(
        config: ServerConfig,
        name: String?,
        provider: String,
        apiKey: String?,
        preset: String? = null,
        upstream: String? = null,
        authMode: String? = null,
        defaultModel: String? = null,
        mapAllModels: Boolean = false,
        quotaUrl: String? = null,
        allowPrivateUpstream: Boolean = false,
        priority: Int = 0,
    ): ApiKeyAccountResponse {
        val payload = buildJsonObject {
            put("type", JsonPrimitive("api"))
            put("provider", JsonPrimitive(provider.trim().lowercase()))
            put("priority", JsonPrimitive(priority))
            if (!name.isNullOrBlank()) put("name", JsonPrimitive(name.trim()))
            if (!apiKey.isNullOrBlank()) put("apiKey", JsonPrimitive(apiKey.trim()))
            if (!preset.isNullOrBlank()) put("preset", JsonPrimitive(preset.trim().lowercase()))
            if (!upstream.isNullOrBlank()) put("upstream", JsonPrimitive(upstream.trim()))
            if (!authMode.isNullOrBlank()) put("authMode", JsonPrimitive(authMode.trim().lowercase()))
            if (!defaultModel.isNullOrBlank()) put("defaultModel", JsonPrimitive(defaultModel.trim()))
            if (mapAllModels) put("mapAllModels", JsonPrimitive(true))
            if (!quotaUrl.isNullOrBlank()) put("quotaUrl", JsonPrimitive(quotaUrl.trim()))
            if (allowPrivateUpstream) put("allowPrivateUpstream", JsonPrimitive(true))
        }
        val raw = executePost(config, "/api/accounts/add", payload.toString(), timeoutSeconds = 30)
        return json.decodeFromString(raw)
    }

    suspend fun editApiKeyAccount(
        config: ServerConfig,
        idOrName: String,
        newName: String? = null,
        provider: String? = null,
        apiKey: String? = null,
        preset: String? = null,
        upstream: String? = null,
        authMode: String? = null,
        defaultModel: String? = null,
        mapAllModels: Boolean? = null,
        quotaUrl: String? = null,
        allowPrivateUpstream: Boolean? = null,
    ): ApiKeyAccountResponse {
        val payload = buildJsonObject {
            put("id", JsonPrimitive(idOrName.trim()))
            if (newName != null) put("name", JsonPrimitive(newName.trim()))
            if (!provider.isNullOrBlank()) put("provider", JsonPrimitive(provider.trim().lowercase()))
            if (!apiKey.isNullOrBlank()) put("apiKey", JsonPrimitive(apiKey.trim()))
            if (preset != null) {
                val cleanPreset = preset.trim().lowercase()
                put("preset", JsonPrimitive(cleanPreset))
                if (cleanPreset.isEmpty()) {
                    put("upstreamLabel", JsonPrimitive(""))
                }
            }
            if (upstream != null) put("upstream", JsonPrimitive(upstream.trim()))
            if (!authMode.isNullOrBlank()) put("authMode", JsonPrimitive(authMode.trim().lowercase()))
            if (defaultModel != null) put("defaultModel", JsonPrimitive(defaultModel.trim()))
            if (mapAllModels != null) put("mapAllModels", JsonPrimitive(mapAllModels))
            if (quotaUrl != null) put("quotaUrl", JsonPrimitive(quotaUrl.trim()))
            if (allowPrivateUpstream != null) put("allowPrivateUpstream", JsonPrimitive(allowPrivateUpstream))
        }
        val raw = executePost(config, "/api/accounts/edit", payload.toString(), timeoutSeconds = 30)
        return json.decodeFromString(raw)
    }

    suspend fun fetchAccountAccess(
        config: ServerConfig,
        accountId: String,
    ): AccountAccessResponse {
        val encodedId = URLEncoder.encode(accountId.trim(), "UTF-8")
        val raw = executeGet(config, "/api/accounts/access?id=$encodedId")
        return json.decodeFromString(raw)
    }

    suspend fun updateAccountAccess(
        config: ServerConfig,
        accountId: String,
        allowedClients: List<String>?,
        allowedClientGroups: List<String>?,
    ): AccountAccessResponse {
        val payload = buildJsonObject {
            put("id", JsonPrimitive(accountId.trim()))
            if (allowedClients == null && allowedClientGroups == null) {
                put("allowedClients", JsonNull)
                put("allowedClientGroups", JsonNull)
            } else {
                put(
                    "allowedClients",
                    buildJsonArray {
                        allowedClients.orEmpty().forEach { add(JsonPrimitive(it.trim())) }
                    },
                )
                put(
                    "allowedClientGroups",
                    buildJsonArray {
                        allowedClientGroups.orEmpty().forEach { add(JsonPrimitive(it.trim())) }
                    },
                )
            }
        }
        val raw = executePost(config, "/api/accounts/access", payload.toString(), timeoutSeconds = 30)
        return json.decodeFromString(raw)
    }

    suspend fun fetchClientGroups(config: ServerConfig): ClientGroupsResponse {
        val raw = executeGet(config, "/api/client-groups")
        return json.decodeFromString(raw)
    }

    suspend fun saveClientGroup(
        config: ServerConfig,
        name: String,
        previousName: String? = null,
        clients: List<String>,
        addAccountIds: List<String> = emptyList(),
        removeAccountIds: List<String> = emptyList(),
    ): ClientGroupSaveResponse {
        val payload = buildJsonObject {
            put("name", JsonPrimitive(name.trim()))
            if (!previousName.isNullOrBlank()) put("previousName", JsonPrimitive(previousName.trim()))
            put(
                "clients",
                buildJsonArray {
                    clients.forEach { add(JsonPrimitive(it.trim())) }
                },
            )
            put(
                "addAccountIds",
                buildJsonArray {
                    addAccountIds.forEach { add(JsonPrimitive(it.trim())) }
                },
            )
            put(
                "removeAccountIds",
                buildJsonArray {
                    removeAccountIds.forEach { add(JsonPrimitive(it.trim())) }
                },
            )
        }
        val raw = executePost(config, "/api/client-groups", payload.toString(), timeoutSeconds = 30)
        return json.decodeFromString(raw)
    }

    suspend fun deleteClientGroup(
        config: ServerConfig,
        name: String,
    ): ClientGroupSaveResponse {
        val payload = buildJsonObject {
            put("name", JsonPrimitive(name.trim()))
        }
        val raw = executeDelete(
            config,
            "/api/client-groups",
            jsonBody = payload.toString(),
            timeoutSeconds = 30,
        )
        return json.decodeFromString(raw)
    }

    suspend fun runFleetHealthCheck(
        config: ServerConfig,
        force: Boolean = true,
    ): BasicActionResponse {
        val payload = buildJsonObject {
            put("force", JsonPrimitive(force))
        }
        return postJson(config, "/api/health-check/run", payload)
    }

    suspend fun setDrain(config: ServerConfig, enable: Boolean): BasicActionResponse {
        val path = if (enable) "/api/drain" else "/api/drain/cancel"
        return postJson(config, path, buildJsonObject {})
    }

    suspend fun restartServer(config: ServerConfig): BasicActionResponse =
        postJson(config, "/api/restart", buildJsonObject {})

    suspend fun sendTestChat(
        config: ServerConfig,
        request: TestChatRequest,
    ): TestChatResponse {
        val raw = executePost(config, "/api/test/chat", json.encodeToString(request), timeoutSeconds = 90)
        return json.decodeFromString(raw)
    }

    suspend fun agyCheckAccount(config: ServerConfig, id: String?): BasicActionResponse {
        val payload = buildJsonObject {
            if (id != null) put("id", JsonPrimitive(id))
        }
        return postJson(config, "/agent-lb/api/agy/accounts/check", payload, timeoutSeconds = 60)
    }

    suspend fun agyRefreshSubscription(config: ServerConfig, id: String): BasicActionResponse {
        val payload = buildJsonObject { put("id", JsonPrimitive(id)) }
        return postJson(config, "/agent-lb/api/agy/accounts/subscription", payload, timeoutSeconds = 45)
    }

    suspend fun agyTestAccount(config: ServerConfig, id: String): BasicActionResponse {
        val payload = buildJsonObject { put("id", JsonPrimitive(id)) }
        return postJson(config, "/agent-lb/api/agy/accounts/test", payload, timeoutSeconds = 90)
    }

    suspend fun agySetEnabled(config: ServerConfig, id: String, enabled: Boolean): BasicActionResponse {
        val payload = buildJsonObject {
            put("id", JsonPrimitive(id))
            put("enabled", JsonPrimitive(enabled))
        }
        return postJson(config, "/agent-lb/api/agy/accounts/enable", payload)
    }

    suspend fun agyPin(config: ServerConfig, id: String?): BasicActionResponse {
        val payload = buildJsonObject {
            put("id", if (id != null) JsonPrimitive(id) else JsonNull)
        }
        return postJson(config, "/agent-lb/api/agy/accounts/pin", payload)
    }

    suspend fun agyClearQuota(config: ServerConfig, id: String): BasicActionResponse {
        val payload = buildJsonObject { put("id", JsonPrimitive(id)) }
        return postJson(config, "/agent-lb/api/agy/accounts/clear-quota", payload)
    }

    suspend fun agyClearHealth(config: ServerConfig, id: String): BasicActionResponse {
        val payload = buildJsonObject { put("id", JsonPrimitive(id)) }
        return postJson(config, "/agent-lb/api/agy/accounts/clear-health", payload)
    }

    suspend fun agyLoginStart(config: ServerConfig): AgyLoginStartResponse {
        val raw = executePost(config, "/agent-lb/api/agy/login/start", "{}", timeoutSeconds = 30)
        return json.decodeFromString(raw)
    }

    suspend fun agyLoginSubmit(
        config: ServerConfig,
        loginId: String,
        code: String,
    ): AgyLoginSubmitResponse {
        val payload = buildJsonObject {
            put("loginId", JsonPrimitive(loginId))
            put("code", JsonPrimitive(code.trim()))
        }
        val raw = executePost(config, "/agent-lb/api/agy/login/submit", payload.toString(), timeoutSeconds = 45)
        return json.decodeFromString(raw)
    }

    suspend fun agyLoginCancel(config: ServerConfig, loginId: String): BasicActionResponse {
        val payload = buildJsonObject { put("loginId", JsonPrimitive(loginId)) }
        return postJson(config, "/agent-lb/api/agy/login/cancel", payload)
    }

    suspend fun startPoolOAuth(config: ServerConfig, provider: String): PoolOAuthStartResponse {
        val cleanProvider = if (provider == "codex") "codex" else "anthropic"
        val raw = executeGet(config, "/agent-lb/oauth/start?provider=$cleanProvider")
        return json.decodeFromString(raw)
    }

    suspend fun completePoolOAuth(
        config: ServerConfig,
        code: String,
        state: String,
        name: String,
        priority: Int,
    ): BasicActionResponse {
        val payload = buildJsonObject {
            put("code", JsonPrimitive(code.trim()))
            put("state", JsonPrimitive(state.trim()))
            put("name", JsonPrimitive(name.trim()))
            put("priority", JsonPrimitive(priority))
        }
        return postJson(config, "/agent-lb/oauth/complete", payload, timeoutSeconds = 45)
    }

    suspend fun exportAnalyticsReport(
        config: ServerConfig,
        format: String,
        window: String,
    ): String = withContext(Dispatchers.IO) {
        val cleanFormat = if (format.equals("json", ignoreCase = true)) "json" else "csv"
        val cleanWindow = if (window == "7d") "7d" else "24h"
        val accept = if (cleanFormat == "json") "application/json" else "text/csv"
        val url = buildUrl(config.baseUrl, "/agent-lb/api/analytics/export?format=$cleanFormat&window=$cleanWindow")
        val req = Request.Builder()
            .url(url)
            .header("Accept", accept)
            .header("x-api-key", config.apiKey.trim())
            .get()
            .build()
        httpClient.newCall(req).execute().use { res ->
            val body = res.body ?: throw AgentLbApiException(res.code, "Pusta odpowiedź z serwera")
            val maxBytes = 4L * 1024L * 1024L
            val declaredLen = body.contentLength()
            if (declaredLen > maxBytes) {
                throw AgentLbApiException(413, "Raport przekracza limit rozmiaru (4 MB)")
            }
            val bytes = body.byteStream().use { input ->
                val out = java.io.ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var total = 0L
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > maxBytes) {
                        throw AgentLbApiException(413, "Raport przekracza limit rozmiaru (4 MB)")
                    }
                    out.write(buf, 0, read)
                }
                out.toByteArray()
            }
            val text = bytes.toString(Charsets.UTF_8)
            if (!res.isSuccessful) {
                val parsedErr = runCatching {
                    json.decodeFromString<BasicActionResponse>(text).error
                }.getOrNull()
                val msg = parsedErr?.takeIf { it.isNotBlank() } ?: "HTTP ${res.code}"
                throw AgentLbApiException(res.code, msg)
            }
            text
        }
    }

    private suspend fun postJson(
        config: ServerConfig,
        path: String,
        payload: JsonObject,
        timeoutSeconds: Long = 30,
    ): BasicActionResponse {
        val raw = executePost(config, path, payload.toString(), timeoutSeconds)
        return runCatching { json.decodeFromString<BasicActionResponse>(raw) }
            .getOrElse { BasicActionResponse(ok = true, message = raw.take(200)) }
    }

    internal suspend fun executeAdminRequest(
        config: ServerConfig,
        path: String,
        payload: JsonObject? = null,
        timeoutSeconds: Long = 30,
    ): String = withContext(Dispatchers.IO) {
        val client = httpClient.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
            .callTimeout(timeoutSeconds + 10, TimeUnit.SECONDS)
            .build()
        val request = Request.Builder()
            .url(buildUrl(config.baseUrl, path))
            .header("Accept", "application/json")
            .header("x-api-key", config.apiKey.trim())
        if (payload != null) request.post(payload.toString().toRequestBody(JSON_MEDIA_TYPE))
        executeRequest(client, request.build(), includeRawError = false)
    }

    private suspend fun executeGet(config: ServerConfig, path: String): String =
        withContext(Dispatchers.IO) {
            val url = buildUrl(config.baseUrl, path)
            val req = Request.Builder()
                .url(url)
                .header("Accept", "application/json")
                .header("x-api-key", config.apiKey.trim())
                .get()
                .build()
            executeRequest(httpClient, req)
        }

    private suspend fun executePost(
        config: ServerConfig,
        path: String,
        jsonBody: String,
        timeoutSeconds: Long = 30,
    ): String = withContext(Dispatchers.IO) {
        val url = buildUrl(config.baseUrl, path)
        val client = if (timeoutSeconds != 30L) {
            httpClient.newBuilder()
                .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
                .callTimeout(timeoutSeconds + 10, TimeUnit.SECONDS)
                .build()
        } else {
            httpClient
        }
        val req = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
            .header("Content-Type", "application/json")
            .header("x-api-key", config.apiKey.trim())
            .post(jsonBody.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        executeRequest(client, req)
    }

    private suspend fun executePatch(
        config: ServerConfig,
        path: String,
        jsonBody: String,
        timeoutSeconds: Long = 30,
    ): String = withContext(Dispatchers.IO) {
        val url = buildUrl(config.baseUrl, path)
        val client = if (timeoutSeconds != 30L) {
            httpClient.newBuilder()
                .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
                .callTimeout(timeoutSeconds + 10, TimeUnit.SECONDS)
                .build()
        } else {
            httpClient
        }
        val req = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
            .header("Content-Type", "application/json")
            .header("x-api-key", config.apiKey.trim())
            .patch(jsonBody.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        executeRequest(client, req)
    }

    private suspend fun executeDelete(
        config: ServerConfig,
        path: String,
        jsonBody: String? = null,
        timeoutSeconds: Long = 30,
    ): String = withContext(Dispatchers.IO) {
        val url = buildUrl(config.baseUrl, path)
        val client = if (timeoutSeconds != 30L) {
            httpClient.newBuilder()
                .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
                .callTimeout(timeoutSeconds + 10, TimeUnit.SECONDS)
                .build()
        } else {
            httpClient
        }
        val builder = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
            .header("x-api-key", config.apiKey.trim())
        if (jsonBody != null) {
            builder
                .header("Content-Type", "application/json")
                .delete(jsonBody.toRequestBody(JSON_MEDIA_TYPE))
        } else {
            builder.delete()
        }
        executeRequest(client, builder.build())
    }

    private fun executeRequest(client: OkHttpClient, req: Request, includeRawError: Boolean = true): String {
        client.newCall(req).execute().use { res ->
            val body = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                val parsedObj = runCatching { json.parseToJsonElement(body).jsonObject }.getOrNull()
                val parsedErr = parsedObj?.get("error")?.jsonPrimitive?.contentOrNull
                val msg = when {
                    res.code == 409 && parsedErr == "muse_bridge_busy" -> {
                        val op = parsedObj["busyOp"]?.jsonPrimitive?.contentOrNull
                        val acct = parsedObj["busyAccount"]?.jsonPrimitive?.contentOrNull
                        val opLabel = when (op) {
                            "check-drive" -> "sprawdzanie Google Drive"
                            "check-all" -> "sprawdzanie wszystkich kont"
                            "periodic-check" -> "sprawdzanie w tle"
                            "renew", "renew-expired", "auto-renew" -> "odnawianie sesji"
                            else -> "sprawdzanie sesji"
                        }
                        if (!acct.isNullOrBlank()) {
                            "Mostek Muse jest zajęty ($opLabel: $acct) — spróbuj za chwilę"
                        } else {
                            "Mostek Muse jest zajęty ($opLabel) — spróbuj za chwilę"
                        }
                    }
                    !parsedErr.isNullOrBlank() -> parsedErr
                    res.code == 401 || res.code == 403 -> "Błąd autoryzacji (HTTP ${res.code}) — sprawdź klucz API"
                    else -> "HTTP ${res.code}${if (includeRawError && body.isNotBlank()) ": ${body.take(180)}" else ""}"
                }
                throw AgentLbApiException(res.code, msg)
            }
            return body
        }
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

        fun normalizeBaseUrl(raw: String): String {
            val trimmed = raw.trim().trimEnd('/')
            require(trimmed.isNotEmpty()) { "Podaj adres URL serwera Agent LB" }
            val withScheme = if (trimmed.startsWith("http://", ignoreCase = true) ||
                trimmed.startsWith("https://", ignoreCase = true)
            ) {
                trimmed
            } else {
                "https://$trimmed"
            }
            return withScheme
                .removeSuffix("/dashboard")
                .removeSuffix("/agent-lb")
                .removeSuffix("/agentlb")
                .trimEnd('/')
        }

        fun buildUrl(baseUrl: String, path: String): String {
            val normalized = normalizeBaseUrl(baseUrl)
            val cleanPath = if (path.startsWith("/")) path else "/$path"
            return "$normalized$cleanPath"
        }

        fun buildInspectorRequestsPath(
            limit: Int = 80,
            failoverOnly: Boolean = false,
            statusClass: String? = null,
            provider: String? = null,
            account: String? = null,
        ): String {
            val clampedLimit = limit.coerceIn(1, 200)
            val params = mutableListOf("limit=$clampedLimit")
            if (failoverOnly) params += "failoverOnly=1"
            val cleanStatusClass = statusClass?.trim()?.lowercase()
            if (cleanStatusClass != null && cleanStatusClass in setOf("2xx", "3xx", "4xx", "5xx")) {
                params += "statusClass=$cleanStatusClass"
            }
            val cleanProvider = provider?.trim()?.lowercase()
            if (cleanProvider != null && cleanProvider in setOf("anthropic", "codex", "agy", "grok", "byok", "muse")) {
                params += "provider=$cleanProvider"
            }
            val cleanAccount = account?.trim().orEmpty()
            if (cleanAccount.isNotEmpty()) params += "account=${URLEncoder.encode(cleanAccount, "UTF-8")}"
            return "/api/inspector/requests?${params.joinToString("&")}"
        }

        fun isSafeGoogleOAuthUrl(rawUrl: String?): Boolean {
            if (rawUrl.isNullOrBlank() || rawUrl.length > 4096) return false
            if (rawUrl.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F || it == '\\' }) return false
            return runCatching {
                val uri = java.net.URI(rawUrl)
                uri.scheme.equals("https", ignoreCase = true) &&
                    uri.host.equals("accounts.google.com", ignoreCase = true) &&
                    uri.userInfo == null &&
                    (uri.port == -1 || uri.port == 443) &&
                    (uri.path?.startsWith("/o/oauth2/") == true)
            }.getOrDefault(false)
        }

        fun isSafeProviderOAuthUrl(rawUrl: String?, provider: String): Boolean {
            if (rawUrl.isNullOrBlank() || rawUrl.length > 4096) return false
            if (rawUrl.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F || it == '\\' }) return false
            return runCatching {
                val uri = java.net.URI(rawUrl)
                if (!uri.scheme.equals("https", ignoreCase = true)) return@runCatching false
                if (uri.userInfo != null) return@runCatching false
                if (uri.port != -1 && uri.port != 443) return@runCatching false
                val host = uri.host?.lowercase() ?: return@runCatching false
                val path = uri.path ?: return@runCatching false
                if (path.contains("..")) return@runCatching false
                val isAuthorizePath = path == "/oauth/authorize" || path == "/oauth/authorize/"
                if (!isAuthorizePath) return@runCatching false
                if (provider == "codex") {
                    host == "auth.openai.com"
                } else {
                    host == "claude.ai" || host == "console.anthropic.com"
                }
            }.getOrDefault(false)
        }

        private fun encodePathSegment(raw: String): String =
            URLEncoder.encode(raw.trim(), "UTF-8").replace("+", "%20")

        fun isSafeMetaOAuthUrl(rawUrl: String?): Boolean {
            if (rawUrl.isNullOrBlank() || rawUrl.length > 2048) return false
            if (rawUrl.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F || it == '\\' }) return false
            return runCatching {
                val uri = java.net.URI(rawUrl)
                if (!uri.scheme.equals("https", ignoreCase = true)) return@runCatching false
                if (uri.userInfo != null) return@runCatching false
                if (uri.port != -1 && uri.port != 443) return@runCatching false
                val host = uri.host?.trim()?.lowercase() ?: return@runCatching false
                val path = uri.path ?: ""
                if (path.contains("..")) return@runCatching false
                host == "auth.meta.com" || host.endsWith(".meta.com")
            }.getOrDefault(false)
        }

        fun isSafeTailscaleNoVncUrl(rawUrl: String?): Boolean {
            if (rawUrl.isNullOrBlank() || rawUrl.length > 2048) return false
            if (rawUrl.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F || it == '\\' }) return false
            return runCatching {
                val uri = java.net.URI(rawUrl)
                val schemeOk = uri.scheme.equals("http", ignoreCase = true) ||
                    uri.scheme.equals("https", ignoreCase = true)
                if (!schemeOk || uri.userInfo != null) return@runCatching false
                val host = uri.host?.trim()?.lowercase() ?: return@runCatching false
                val octets = host.split('.')
                if (octets.size != 4) return@runCatching false
                val nums = octets.map { it.toIntOrNull() ?: return@runCatching false }
                if (nums.any { it !in 0..255 }) return@runCatching false
                // Tailscale CGNAT 100.64.0.0/10 or RFC1918 private LAN only
                (nums[0] == 100 && nums[1] in 64..127) ||
                    nums[0] == 10 ||
                    (nums[0] == 172 && nums[1] in 16..31) ||
                    (nums[0] == 192 && nums[1] == 168)
            }.getOrDefault(false)
        }

        fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .followSslRedirects(false)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .callTimeout(40, TimeUnit.SECONDS)
            .build()
    }
}
