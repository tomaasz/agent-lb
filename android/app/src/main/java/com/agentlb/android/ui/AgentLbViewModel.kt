package com.agentlb.android.ui

import android.app.Application
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.PersistableBundle
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.agentlb.android.BuildConfig
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgentLbApiException
import com.agentlb.android.core.AgyAccount
import com.agentlb.android.core.AgyAccountsResponse
import com.agentlb.android.core.AlertsResponse
import com.agentlb.android.core.ApkInstaller
import com.agentlb.android.core.AppUpdateInfo
import com.agentlb.android.core.AppUpdateManager
import com.agentlb.android.core.BasicActionResponse
import com.agentlb.android.core.BillingReportSharer
import com.agentlb.android.core.CACHE_ERROR_PL
import com.agentlb.android.core.FleetAlert
import com.agentlb.android.core.FleetAlertEvaluator
import com.agentlb.android.core.FleetCapacity
import com.agentlb.android.core.promptCacheLine
import com.agentlb.android.core.InspectorEvent
import com.agentlb.android.core.InspectorAccountFilter
import com.agentlb.android.core.InstallLaunchResult
import com.agentlb.android.core.MuseAccount
import com.agentlb.android.core.MuseAccountsResponse
import com.agentlb.android.core.PoolAccount
import com.agentlb.android.core.SecureCredentialStore
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.ServerProfile
import com.agentlb.android.core.StatusResponse
import com.agentlb.android.core.TestChatRequest
import java.io.File
import com.agentlb.android.widget.AgentLbWidgetProvider
import com.agentlb.android.work.FleetMonitorWorker
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.UUID

data class ChatEntry(
    val id: Long,
    val provider: String,
    val accountLabel: String,
    val modelLabel: String,
    val prompt: String,
    val reply: String,
    val ok: Boolean,
    val durationMs: Long?,
    val totalTokens: Int?,
)

data class AgyLoginSession(
    val loginId: String,
    val url: String,
    val expiresAt: Long?,
)

data class PoolReloginSession(
    val accountName: String,
    val provider: String,
    val priority: Int,
    val authUrl: String,
    val state: String,
    val deadRefreshToken: Boolean,
)

data class MuseLoginSession(
    val accountName: String,
    val sessionId: String,
    val novncUrl: String,
    val expiresAt: String?,
    val regionId: String?,
    val egressIp: String?,
    val egressCountry: String?,
)

data class MuseOauthSession(
    val accountName: String,
    val flowId: String,
    val userCode: String,
    val verificationUrl: String,
    val intervalSec: Int = 5,
    val statusText: String = "Otwórz auth.meta.com w przeglądarce i zatwierdź kod — czekam automatycznie…",
)

data class UpdateUiState(
    val currentVersion: String = BuildConfig.VERSION_NAME,
    val githubRepo: String = BuildConfig.GITHUB_REPO,
    val isDebugBuild: Boolean = BuildConfig.DEBUG,
    val isChecking: Boolean = false,
    val isDownloading: Boolean = false,
    val downloadProgress: Float? = null,
    val availableUpdate: AppUpdateInfo? = null,
    val downloadedApkPath: String? = null,
    val downloadedVersionTag: String? = null,
    val dismissedTag: String? = null,
    val lastCheckedMs: Long? = null,
    val statusMessage: String? = null,
    val errorMessage: String? = null,
) {
    val hasVerifiedDownloadForAvailable: Boolean
        get() = availableUpdate != null &&
            !downloadedApkPath.isNullOrBlank() &&
            downloadedVersionTag == availableUpdate.tagName
}

data class AgentLbUiState(
    val config: ServerConfig = ServerConfig(),
    val isConnecting: Boolean = false,
    val isRefreshing: Boolean = false,
    val connectionError: String? = null,
    val status: StatusResponse? = null,
    val sessionRole: String? = null,
    val agy: AgyAccountsResponse? = null,
    val muse: MuseAccountsResponse? = null,
    val serverAlerts: AlertsResponse? = null,
    val alerts: List<FleetAlert> = emptyList(),
    val fleetCapacity: FleetCapacity? = null,
    val promptCacheLine: String? = null,
    val inspectorEvents: List<InspectorEvent> = emptyList(),
    val inspectorTotalBuffered: Int = 0,
    val isInspectorLoading: Boolean = false,
    val inspectorError: String? = null,
    val inspectorAccountFilter: InspectorAccountFilter? = null,
    val busyKeys: Set<String> = emptySet(),
    val lastUpdatedMs: Long? = null,
    val snackbarMessage: String? = null,
    val chatEntries: List<ChatEntry> = emptyList(),
    val isSendingChat: Boolean = false,
    val agyLoginSession: AgyLoginSession? = null,
    val isAgyLoginBusy: Boolean = false,
    val poolReloginSession: PoolReloginSession? = null,
    val isPoolReloginBusy: Boolean = false,
    val museLoginSession: MuseLoginSession? = null,
    val isMuseLoginBusy: Boolean = false,
    val museOauthSession: MuseOauthSession? = null,
    val isMuseOauthBusy: Boolean = false,
    val museRenewUnsupported: Boolean = false,
    val connectSuccessSeq: Int = 0,
    val update: UpdateUiState = UpdateUiState(),
)

class AgentLbViewModel(application: Application) : AndroidViewModel(application) {
    private val store = SecureCredentialStore(application)
    internal val api = AgentLbApiClient()
    private val updater = AppUpdateManager(
        githubRepo = BuildConfig.GITHUB_REPO,
        currentVersion = BuildConfig.VERSION_NAME,
        isDebugBuild = BuildConfig.DEBUG,
    )

    private val _uiState = MutableStateFlow(AgentLbUiState(config = store.loadConfig()))
    val uiState: StateFlow<AgentLbUiState> = _uiState.asStateFlow()

    private var pollingJob: Job? = null
    private var inspectorJob: Job? = null
    private var chatJob: Job? = null
    private var updateDownloadJob: Job? = null
    private var museOauthStartJob: Job? = null
    private var museOauthPollJob: Job? = null

    private suspend fun <T> fetchOptional(block: suspend () -> T): T? = try {
        block()
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }

    private fun mergeAlertSnapshotKeys(
        alerts: List<FleetAlert>,
        previousKeys: Set<String>,
        serverAlertsAvailable: Boolean,
    ): Set<String> {
        val next = alerts.mapTo(mutableSetOf()) { it.key }
        if (!serverAlertsAvailable) {
            previousKeys.filterTo(next) { it.startsWith("server:") }
        }
        return next
    }

    init {
        if (_uiState.value.config.isConfigured) {
            startPolling()
        }
        checkForUpdates(manual = false)
    }

    fun consumeSnackbar() {
        _uiState.update { it.copy(snackbarMessage = null) }
    }

    fun showSnackbar(message: String) {
        if (message.isNotBlank()) {
            _uiState.update { it.copy(snackbarMessage = message) }
        }
    }

    fun clearConnectionError() {
        _uiState.update { it.copy(connectionError = null) }
    }

    fun connect(rawName: String, rawUrl: String, rawApiKey: String) {
        viewModelScope.launch {
            val normalizedUrl = try {
                AgentLbApiClient.normalizeBaseUrl(rawUrl)
            } catch (e: Exception) {
                _uiState.update { it.copy(connectionError = e.message ?: "Nieprawidłowy adres URL") }
                return@launch
            }
            val cleanKey = rawApiKey.trim()
            if (cleanKey.isBlank()) {
                _uiState.update { it.copy(connectionError = "Podaj klucz API administratora (x-api-key)") }
                return@launch
            }

            val currentConfig = _uiState.value.config
            val existingSameUrl = currentConfig.profiles.firstOrNull {
                it.baseUrl.equals(normalizedUrl, ignoreCase = true)
            }
            val profile = ServerProfile(
                id = existingSameUrl?.id ?: UUID.randomUUID().toString(),
                name = rawName.trim().ifBlank { SecureCredentialStore.defaultProfileName(normalizedUrl) },
                baseUrl = normalizedUrl,
                apiKey = cleanKey,
            )
            val nextProfiles = currentConfig.profiles.filterNot { it.id == profile.id } + profile
            val candidate = currentConfig.copy(
                profiles = nextProfiles,
                activeProfileId = profile.id,
            )

            _uiState.update { it.copy(isConnecting = true, connectionError = null) }
            try {
                val status = api.verifyConnection(candidate)
                val sessionRole = fetchOptional { api.fetchSessionRole(candidate) }
                val agy = fetchOptional { api.fetchAgyAccounts(candidate) }
                val muse = fetchOptional { api.fetchMuseAccounts(candidate) }
                val serverAlerts = fetchOptional { api.fetchAlerts(candidate) }
                inspectorJob?.cancel()
                inspectorJob = null
                store.saveConfig(candidate)
                FleetMonitorWorker.syncSchedule(getApplication(), candidate.backgroundAlertsEnabled)
                val alerts = FleetAlertEvaluator.evaluate(status, agy, serverAlerts = serverAlerts, muse = muse)
                val prevKeys = store.loadAlertSnapshot(profile.id)
                store.saveAlertSnapshot(
                    mergeAlertSnapshotKeys(alerts, prevKeys, serverAlerts != null),
                    profile.id,
                )
                AgentLbWidgetProvider.saveAndUpdate(
                    getApplication(),
                    candidate.serverName,
                    status,
                    agy,
                    serverAlerts,
                    muse = muse,
                )
                chatJob?.cancel()
                museOauthStartJob?.cancel()
                museOauthStartJob = null
                museOauthPollJob?.cancel()
                museOauthPollJob = null
                _uiState.update {
                    it.copy(
                        config = candidate,
                        isConnecting = false,
                        connectionError = null,
                        status = status,
                        sessionRole = sessionRole,
                        agy = agy,
                        muse = muse,
                        serverAlerts = serverAlerts,
                        alerts = alerts,
                        inspectorEvents = emptyList(),
                        inspectorTotalBuffered = 0,
                        isInspectorLoading = false,
                        inspectorError = null,
                        inspectorAccountFilter = null,
                        chatEntries = emptyList(),
                        isSendingChat = false,
                        agyLoginSession = null,
                        poolReloginSession = null,
                        museLoginSession = null,
                        museOauthSession = null,
                        isMuseOauthBusy = false,
                        museRenewUnsupported = false,
                        lastUpdatedMs = System.currentTimeMillis(),
                        connectSuccessSeq = it.connectSuccessSeq + 1,
                        snackbarMessage = "Połączono z ${profile.name}",
                    )
                }
                startPolling(initialDelay = true)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isConnecting = false,
                        connectionError = e.message ?: "Nie udało się połączyć z serwerem",
                    )
                }
            }
        }
    }

    fun switchProfile(profileId: String) {
        val currentConfig = _uiState.value.config
        val target = currentConfig.profiles.firstOrNull { it.id == profileId } ?: return
        if (target.id == currentConfig.activeProfileId) return
        val updated = currentConfig.copy(activeProfileId = target.id)
        inspectorJob?.cancel()
        inspectorJob = null
        store.saveConfig(updated)
        chatJob?.cancel()
        museOauthStartJob?.cancel()
        museOauthStartJob = null
        museOauthPollJob?.cancel()
        museOauthPollJob = null
        _uiState.update {
            it.copy(
                config = updated,
                status = null,
                sessionRole = null,
                agy = null,
                muse = null,
                serverAlerts = null,
                alerts = emptyList(),
                inspectorEvents = emptyList(),
                inspectorTotalBuffered = 0,
                isInspectorLoading = false,
                inspectorError = null,
                inspectorAccountFilter = null,
                chatEntries = emptyList(),
                isSendingChat = false,
                agyLoginSession = null,
                poolReloginSession = null,
                museLoginSession = null,
                museOauthSession = null,
                isMuseOauthBusy = false,
                museRenewUnsupported = false,
                connectionError = null,
                snackbarMessage = "Przełączono na ${target.name}",
            )
        }
        startPolling(initialDelay = false)
    }

    fun deleteProfile(profileId: String) {
        val currentConfig = _uiState.value.config
        val remaining = currentConfig.profiles.filterNot { it.id == profileId }
        if (remaining.isEmpty()) {
            disconnectAll()
            return
        }
        val nextActiveId = if (currentConfig.activeProfileId == profileId) {
            remaining.first().id
        } else {
            currentConfig.activeProfileId
        }
        val updated = currentConfig.copy(profiles = remaining, activeProfileId = nextActiveId)
        store.saveConfig(updated)
        val switched = nextActiveId != currentConfig.activeProfileId
        if (switched) {
            inspectorJob?.cancel()
            inspectorJob = null
            chatJob?.cancel()
            museOauthStartJob?.cancel()
            museOauthStartJob = null
            museOauthPollJob?.cancel()
            museOauthPollJob = null
        }
        _uiState.update {
            it.copy(
                config = updated,
                status = if (switched) null else it.status,
                sessionRole = if (switched) null else it.sessionRole,
                agy = if (switched) null else it.agy,
                muse = if (switched) null else it.muse,
                serverAlerts = if (switched) null else it.serverAlerts,
                alerts = if (switched) emptyList() else it.alerts,
                inspectorEvents = if (switched) emptyList() else it.inspectorEvents,
                inspectorTotalBuffered = if (switched) 0 else it.inspectorTotalBuffered,
                isInspectorLoading = if (switched) false else it.isInspectorLoading,
                inspectorError = if (switched) null else it.inspectorError,
                inspectorAccountFilter = if (switched) null else it.inspectorAccountFilter,
                chatEntries = if (switched) emptyList() else it.chatEntries,
                isSendingChat = if (switched) false else it.isSendingChat,
                agyLoginSession = if (switched) null else it.agyLoginSession,
                poolReloginSession = if (switched) null else it.poolReloginSession,
                museLoginSession = if (switched) null else it.museLoginSession,
                museOauthSession = if (switched) null else it.museOauthSession,
                isMuseOauthBusy = if (switched) false else it.isMuseOauthBusy,
                museRenewUnsupported = if (switched) false else it.museRenewUnsupported,
                snackbarMessage = "Usunięto profil serwera",
            )
        }
        if (switched) startPolling(initialDelay = false)
    }

    fun disconnectAll() {
        pollingJob?.cancel()
        pollingJob = null
        inspectorJob?.cancel()
        inspectorJob = null
        chatJob?.cancel()
        museOauthStartJob?.cancel()
        museOauthStartJob = null
        museOauthPollJob?.cancel()
        museOauthPollJob = null
        store.clearAllCredentials()
        FleetMonitorWorker.syncSchedule(getApplication(), false)
        AgentLbWidgetProvider.updateAllWidgets(getApplication(), null)
        _uiState.update { current ->
            AgentLbUiState(
                config = store.loadConfig(),
                snackbarMessage = "Wylogowano ze wszystkich serwerów",
                update = current.update,
            )
        }
    }

    fun updateSettings(backgroundAlerts: Boolean, pollIntervalSeconds: Int) {
        val updated = _uiState.value.config.copy(
            backgroundAlertsEnabled = backgroundAlerts,
            pollIntervalSeconds = pollIntervalSeconds.coerceIn(5, 120),
        )
        store.saveConfig(updated)
        FleetMonitorWorker.syncSchedule(getApplication(), updated.isConfigured && updated.backgroundAlertsEnabled)
        _uiState.update { it.copy(config = updated, snackbarMessage = "Zapisano ustawienia") }
        if (updated.isConfigured) {
            startPolling(initialDelay = true)
        }
    }

    fun refreshNow() {
        val config = _uiState.value.config
        if (!config.isConfigured) return
        viewModelScope.launch {
            fetchSnapshot(config, showSpinner = true)
        }
    }

    fun setInspectorAccountFilter(filter: InspectorAccountFilter?) {
        if (_uiState.value.inspectorAccountFilter == filter) return
        inspectorJob?.cancel()
        _uiState.update {
            it.copy(
                inspectorAccountFilter = filter,
                inspectorEvents = emptyList(),
                inspectorTotalBuffered = 0,
                isInspectorLoading = true,
                inspectorError = null,
            )
        }
    }

    fun refreshInspector(showSpinner: Boolean = true) {
        val initial = _uiState.value
        val config = initial.config
        val filter = initial.inspectorAccountFilter
        if (!config.isConfigured) return
        inspectorJob?.cancel()
        inspectorJob = viewModelScope.launch {
            if (showSpinner) {
                _uiState.update { it.copy(isInspectorLoading = true, inspectorError = null) }
            }
            try {
                val accountKey = filter?.let { it.id.ifBlank { it.name } }
                val limit = 80
                val res = api.fetchInspectorRequests(config, limit = limit, provider = filter?.provider, account = accountKey)
                val items = if (filter == null) res.items else {
                    val matching = res.items.filter(filter::matches)
                    val legacy = if (matching.size < limit && filter.name.isNotBlank() && !filter.name.equals(accountKey, ignoreCase = true)) {
                        fetchOptional { api.fetchInspectorRequests(config, limit = limit, provider = filter.provider, account = filter.name) }
                            ?.items.orEmpty().filter(filter::matches)
                    } else emptyList()
                    (matching + legacy).distinctBy { it.id }.sortedByDescending { it.id }.take(limit)
                }
                _uiState.update {
                    if (it.config.activeProfileId != config.activeProfileId || it.inspectorAccountFilter != filter) it
                    else it.copy(
                        inspectorEvents = items,
                        inspectorTotalBuffered = res.totalBuffered,
                        isInspectorLoading = false,
                        inspectorError = null,
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update {
                    if (it.config.activeProfileId != config.activeProfileId || it.inspectorAccountFilter != filter) it
                    else it.copy(
                        isInspectorLoading = false,
                        inspectorError = e.message ?: "Nie udało się pobrać logów inspektora",
                    )
                }
            }
        }
    }

    private fun startPolling(initialDelay: Boolean = false) {
        pollingJob?.cancel()
        pollingJob = viewModelScope.launch {
            if (initialDelay) {
                delay(_uiState.value.config.pollIntervalSeconds.coerceIn(5, 120) * 1000L)
            }
            while (isActive) {
                val cfg = _uiState.value.config
                if (!cfg.isConfigured) break
                fetchSnapshot(cfg, showSpinner = _uiState.value.status == null)
                delay(cfg.pollIntervalSeconds.coerceIn(5, 120) * 1000L)
            }
        }
    }

    private suspend fun fetchSnapshot(config: ServerConfig, showSpinner: Boolean) {
        if (showSpinner) {
            _uiState.update { it.copy(isRefreshing = true) }
        }
        try {
            val status = api.fetchStatus(config)
            val sessionRole = _uiState.value.sessionRole ?: fetchOptional { api.fetchSessionRole(config) }
            val agy = fetchOptional { api.fetchAgyAccounts(config) }
            val muse = fetchOptional { api.fetchMuseAccounts(config) }
            val serverAlerts = fetchOptional { api.fetchAlerts(config) }
            val capacity = fetchOptional { api.fetchFleetCapacity(config) }
            val cacheSummary = fetchOptional { api.fetchPromptCacheSummary(config) }
            if (_uiState.value.config.activeProfileId != config.activeProfileId) return
            val alerts = FleetAlertEvaluator.evaluate(status, agy, serverAlerts = serverAlerts, muse = muse)
            val prevKeys = store.loadAlertSnapshot(config.activeProfileId)
            store.saveAlertSnapshot(
                mergeAlertSnapshotKeys(alerts, prevKeys, serverAlerts != null),
                config.activeProfileId,
            )
            val previousSnapshot = if (capacity == null) store.loadWidgetSnapshot() else null
            val built = AgentLbWidgetProvider.buildSnapshot(
                config.serverName,
                status,
                agy,
                serverAlerts = serverAlerts,
                capacity = capacity,
                previous = previousSnapshot,
                muse = muse,
            ).let { snapshot ->
                if (capacity == null && previousSnapshot != null) {
                    snapshot.copy(updatedAtMs = previousSnapshot.updatedAtMs)
                } else {
                    snapshot
                }
            }
            store.saveWidgetSnapshot(built)
            AgentLbWidgetProvider.updateAllWidgets(getApplication(), built)
            _uiState.update {
                if (it.config.activeProfileId != config.activeProfileId) it
                else it.copy(
                    isRefreshing = false,
                    connectionError = null,
                    status = status,
                    sessionRole = sessionRole,
                    agy = agy,
                    muse = muse,
                    serverAlerts = serverAlerts,
                    alerts = alerts,
                    fleetCapacity = capacity ?: it.fleetCapacity,
                    promptCacheLine = if (cacheSummary == null) {
                        CACHE_ERROR_PL
                    } else {
                        promptCacheLine(
                            cacheHitPct = cacheSummary.cacheHitPct,
                            estimatedSavingsUsd = cacheSummary.estimatedSavingsUsd,
                            cacheBreaks = cacheSummary.cacheBreaks,
                        )
                    },
                    lastUpdatedMs = System.currentTimeMillis(),
                )
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            _uiState.update {
                if (it.config.activeProfileId != config.activeProfileId) it
                else it.copy(
                    isRefreshing = false,
                    connectionError = e.message ?: "Błąd odświeżania stanu floty",
                )
            }
        }
    }

    private fun runAccountAction(busyKey: String, block: suspend (ServerConfig) -> String) {
        val config = _uiState.value.config
        if (!config.isConfigured || busyKey in _uiState.value.busyKeys) return
        viewModelScope.launch {
            _uiState.update { it.copy(busyKeys = it.busyKeys + busyKey) }
            try {
                val msg = block(config)
                _uiState.update { it.copy(snackbarMessage = msg) }
                fetchSnapshot(config, showSpinner = false)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update { it.copy(snackbarMessage = e.message ?: "Operacja nie powiodła się") }
            } finally {
                _uiState.update { it.copy(busyKeys = it.busyKeys - busyKey) }
            }
        }
    }

    private fun requireOk(res: BasicActionResponse, fallback: String): BasicActionResponse {
        if (!res.ok) throw IllegalStateException(res.error?.takeIf { it.isNotBlank() } ?: fallback)
        return res
    }

    fun togglePoolAccount(account: PoolAccount) =
        runAccountAction("pool:${account.stableId}") { cfg ->
            val nextDisabled = !account.disabled
            requireOk(api.togglePoolAccount(cfg, account.stableId, nextDisabled), "Nie udało się zmienić stanu konta")
            if (nextDisabled) "Wyłączono ${account.name}" else "Włączono ${account.name}"
        }

    fun promotePoolAccount(account: PoolAccount) =
        runAccountAction("pool:${account.stableId}") { cfg ->
            requireOk(api.setPoolAccountPriority(cfg, account.stableId, 0), "Nie udało się zmienić priorytetu")
            "Ustawiono najwyższy priorytet dla ${account.name}"
        }

    fun resetPoolCircuitBreaker(account: PoolAccount) =
        runAccountAction("pool:${account.stableId}") { cfg ->
            requireOk(api.resetCircuitBreaker(cfg, account.stableId), "Nie udało się zresetować bezpiecznika")
            "Zresetowano bezpiecznik dla ${account.name}"
        }

    fun probePoolAccount(account: PoolAccount) =
        runAccountAction("pool:${account.stableId}") { cfg ->
            requireOk(api.probePoolAccount(cfg, account.name), "Nie udało się odświeżyć limitów")
            "Odświeżono limity dla ${account.name}"
        }

    fun testPoolAccount(account: PoolAccount) =
        runAccountAction("test:${account.stableId}") { cfg ->
            val testProvider = if (account.isGrok) "grok" else account.provider
            val model = account.defaultModel?.takeIf { it.isNotBlank() } ?: when (testProvider) {
                "codex" -> "gpt-5.6-sol"
                "anthropic" -> "claude-haiku-4-5-20251001"
                "grok" -> "grok-4-1-fast-non-reasoning"
                else -> null
            }
            val res = api.sendTestChat(
                cfg,
                TestChatRequest(
                    provider = testProvider,
                    account = account.name,
                    model = model,
                    message = "Reply with OK",
                ),
            )
            if (res.ok) {
                "Test OK (${account.name}, ${res.durationMs ?: 0} ms)"
            } else {
                "Test nieudany (${account.name}): ${res.error ?: "błąd"}"
            }
        }

    fun runFleetHealthCheck() =
        runAccountAction("fleet:health") { cfg ->
            api.runFleetHealthCheck(cfg, force = true)
            "Zakończono diagnostykę całej floty"
        }

    fun toggleDrain() =
        runAccountAction("server:drain") { cfg ->
            val currentlyDraining = _uiState.value.status?.draining == true
            api.setDrain(cfg, enable = !currentlyDraining)
            if (!currentlyDraining) "Włączono tryb opróżniania (drain)" else "Anulowano tryb opróżniania"
        }

    fun restartServer() =
        runAccountAction("server:restart") { cfg ->
            api.restartServer(cfg)
            "Zlecono restart serwera Agent LB"
        }

    fun exportBillingReport(format: String, window: String) {
        val config = _uiState.value.config
        val busyKey = "analytics:export"
        if (!config.isConfigured || busyKey in _uiState.value.busyKeys) return
        val cleanFormat = if (format.equals("json", ignoreCase = true)) "json" else "csv"
        val cleanWindow = if (window == "7d") "7d" else "24h"
        viewModelScope.launch {
            _uiState.update { it.copy(busyKeys = it.busyKeys + busyKey) }
            try {
                val content = api.exportAnalyticsReport(config, cleanFormat, cleanWindow)
                val shared = BillingReportSharer.saveAndShareReport(
                    context = getApplication(),
                    format = cleanFormat,
                    window = cleanWindow,
                    content = content,
                )
                val msg = if (shared) {
                    "Przygotowano raport ${cleanFormat.uppercase()} ($cleanWindow)"
                } else {
                    "Nie udało się otworzyć udostępniania raportu"
                }
                _uiState.update { it.copy(snackbarMessage = msg) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(snackbarMessage = e.message ?: "Błąd eksportu raportu użycia")
                }
            } finally {
                _uiState.update { it.copy(busyKeys = it.busyKeys - busyKey) }
            }
        }
    }

    fun checkAgyPool() =
        runAccountAction("agy:pool") { cfg ->
            val res = api.agyCheckAccount(cfg, null)
            when {
                (res.failed ?: 0) > 0 -> "Sprawdzenie puli AGY zakończone z błędami (${res.failed})"
                (res.restricted ?: 0) > 0 -> "Sprawdzenie puli AGY wykryło ograniczenia (${res.restricted})"
                else -> "Sprawdzenie puli AGY zakończone OK"
            }
        }

    fun testAgyAccountFull(accountId: String, displayName: String) =
        runAccountAction("agy:$accountId") { cfg ->
            val (checkOutcome, subOutcome) = coroutineScope {
                val checkDeferred = async {
                    try {
                        Result.success(api.agyCheckAccount(cfg, accountId))
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        Result.failure(e)
                    }
                }
                val subDeferred = async {
                    try {
                        Result.success(api.agyRefreshSubscription(cfg, accountId))
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        Result.failure(e)
                    }
                }
                checkDeferred.await() to subDeferred.await()
            }
            val testRes = api.agyTestAccount(cfg, accountId)

            val checkRes = checkOutcome.getOrNull()
            val subRes = subOutcome.getOrNull()
            val issues = mutableListOf<String>()
            if (checkRes == null || !checkRes.ok) {
                val err = checkRes?.error ?: checkOutcome.exceptionOrNull()?.message ?: "błąd"
                issues += "Dostęp: $err"
            } else if ((checkRes.failed ?: 0) > 0) {
                issues += "Dostęp: błąd sprawdzenia"
            } else if ((checkRes.restricted ?: 0) > 0 || checkRes.diagnosticsStatus in AgyAccount.RESTRICTED_AGY_STATUSES) {
                issues += "Dostęp: ${FleetAlertEvaluator.agyStatusLabel(checkRes.diagnosticsStatus)}"
            }
            if (subRes == null || !subRes.ok) {
                val err = subRes?.error ?: subOutcome.exceptionOrNull()?.message ?: "błąd"
                issues += "Subskrypcja: $err"
            }
            if (!testRes.ok) {
                issues += "Test: ${testRes.error ?: "błąd"}"
            }

            if (issues.isEmpty()) {
                "$displayName: dostęp, subskrypcja i test OK (${testRes.ms ?: 0} ms)"
            } else {
                val prefix = if (testRes.ok) "Test OK (${testRes.ms ?: 0} ms) · " else ""
                "$displayName: $prefix${issues.joinToString(" · ")}"
            }
        }

    fun toggleAgyEnabled(accountId: String, currentlyEnabled: Boolean, displayName: String) =
        runAccountAction("agy:$accountId") { cfg ->
            requireOk(api.agySetEnabled(cfg, accountId, !currentlyEnabled), "Nie udało się zmienić stanu konta AGY")
            if (currentlyEnabled) "Wyłączono $displayName" else "Włączono $displayName"
        }

    fun toggleAgyPin(accountId: String, currentlyPinned: Boolean, displayName: String) =
        runAccountAction("agy:$accountId") { cfg ->
            requireOk(api.agyPin(cfg, if (currentlyPinned) null else accountId), "Nie udało się zmienić przypięcia konta AGY")
            if (currentlyPinned) "Odpięto $displayName" else "Przypięto $displayName"
        }

    fun clearAgyQuota(accountId: String, displayName: String) =
        runAccountAction("agy:$accountId") { cfg ->
            requireOk(api.agyClearQuota(cfg, accountId), "Nie udało się wyczyścić limitu")
            "Wyczyszczono blokadę limitu dla $displayName"
        }

    fun clearAgyHealth(accountId: String, displayName: String) =
        runAccountAction("agy:$accountId") { cfg ->
            requireOk(api.agyClearHealth(cfg, accountId), "Nie udało się wyczyścić błędu zdrowia")
            "Wyczyszczono błąd zdrowia dla $displayName"
        }

    fun startAgyLogin() {
        val config = _uiState.value.config
        if (!config.isConfigured || _uiState.value.isAgyLoginBusy) return
        viewModelScope.launch {
            _uiState.update { it.copy(isAgyLoginBusy = true) }
            try {
                val res = api.agyLoginStart(config)
                if (!res.ok || res.loginId.isNullOrBlank() || !AgentLbApiClient.isSafeGoogleOAuthUrl(res.url)) {
                    throw IllegalStateException(res.error ?: "Nieprawidłowy lub niebezpieczny adres logowania Google")
                }
                _uiState.update {
                    it.copy(
                        isAgyLoginBusy = false,
                        agyLoginSession = AgyLoginSession(
                            loginId = res.loginId,
                            url = res.url!!,
                            expiresAt = res.expiresAt,
                        ),
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isAgyLoginBusy = false,
                        snackbarMessage = e.message ?: "Błąd uruchamiania logowania AGY",
                    )
                }
            }
        }
    }

    fun submitAgyLogin(code: String) {
        val config = _uiState.value.config
        val session = _uiState.value.agyLoginSession ?: return
        val trimmed = code.trim()
        if (!config.isConfigured || trimmed.isBlank() || _uiState.value.isAgyLoginBusy) return
        viewModelScope.launch {
            _uiState.update { it.copy(isAgyLoginBusy = true) }
            try {
                val res = api.agyLoginSubmit(config, session.loginId, trimmed)
                if (!res.ok) throw IllegalStateException(res.error ?: "Kod autoryzacyjny został odrzucony")
                _uiState.update {
                    it.copy(
                        isAgyLoginBusy = false,
                        agyLoginSession = null,
                        snackbarMessage = "Zalogowano konto AGY: ${res.account?.email ?: "OK"}",
                    )
                }
                fetchSnapshot(config, showSpinner = false)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isAgyLoginBusy = false,
                        snackbarMessage = e.message ?: "Błąd potwierdzania logowania AGY",
                    )
                }
            }
        }
    }

    fun cancelAgyLogin() {
        val config = _uiState.value.config
        val session = _uiState.value.agyLoginSession
        _uiState.update { it.copy(agyLoginSession = null, isAgyLoginBusy = false) }
        if (config.isConfigured && session != null) {
            viewModelScope.launch {
                runCatching { api.agyLoginCancel(config, session.loginId) }
            }
        }
    }

    fun startPoolRelogin(account: PoolAccount) {
        val config = _uiState.value.config
        if (!config.isConfigured || _uiState.value.isPoolReloginBusy) return
        val provider = if (account.provider == "codex") "codex" else "anthropic"
        viewModelScope.launch {
            _uiState.update { it.copy(isPoolReloginBusy = true) }
            try {
                val res = api.startPoolOAuth(config, provider)
                if (!res.ok || res.state.isNullOrBlank() || !AgentLbApiClient.isSafeProviderOAuthUrl(res.authUrl, provider)) {
                    throw IllegalStateException(res.error ?: "Nieprawidłowy lub niebezpieczny adres logowania OAuth")
                }
                _uiState.update {
                    it.copy(
                        isPoolReloginBusy = false,
                        poolReloginSession = PoolReloginSession(
                            accountName = account.name,
                            provider = provider,
                            priority = account.priority,
                            authUrl = res.authUrl!!,
                            state = res.state,
                            deadRefreshToken = account.deadRefreshToken,
                        ),
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isPoolReloginBusy = false,
                        snackbarMessage = e.message ?: "Nie udało się rozpocząć logowania OAuth",
                    )
                }
            }
        }
    }

    fun submitPoolRelogin(code: String) {
        val config = _uiState.value.config
        val session = _uiState.value.poolReloginSession ?: return
        val trimmed = code.trim()
        if (!config.isConfigured || trimmed.isBlank() || _uiState.value.isPoolReloginBusy) return
        viewModelScope.launch {
            _uiState.update { it.copy(isPoolReloginBusy = true) }
            try {
                val res = api.completePoolOAuth(
                    config = config,
                    code = trimmed,
                    state = session.state,
                    name = session.accountName,
                    priority = session.priority,
                )
                if (!res.ok) throw IllegalStateException(res.error ?: "Kod autoryzacyjny został odrzucony")
                _uiState.update {
                    it.copy(
                        isPoolReloginBusy = false,
                        poolReloginSession = null,
                        snackbarMessage = "Odnowiono sesję OAuth: ${session.accountName}",
                    )
                }
                fetchSnapshot(config, showSpinner = false)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isPoolReloginBusy = false,
                        snackbarMessage = e.message ?: "Błąd odnawiania sesji OAuth",
                    )
                }
            }
        }
    }

    fun cancelPoolRelogin() {
        _uiState.update { it.copy(poolReloginSession = null, isPoolReloginBusy = false) }
    }

    fun addMuseAccount(
        name: String,
        email: String?,
        password: String?,
        vpnRegion: String?,
        exchangeDir: String?,
        autoApproveDriveTools: Boolean,
    ) = runAccountAction("muse:add") { cfg ->
        val res = api.addMuseAccount(
            config = cfg,
            name = name,
            email = email,
            password = password,
            vpnRegion = vpnRegion,
            exchangeDir = exchangeDir,
            autoApproveDriveTools = autoApproveDriveTools,
        )
        if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się dodać konta Muse")
        "Dodano konto Muse: ${res.account?.name ?: name.trim()}"
    }

    fun renameMuseAccount(account: MuseAccount, newName: String) =
        runAccountAction("muse:${account.name}") { cfg ->
            val trimmed = newName.trim().lowercase()
            if (trimmed.isEmpty()) throw IllegalArgumentException("Nowa nazwa nie może być pusta")
            val res = api.updateMuseAccount(cfg, account.name, newName = trimmed)
            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się zmienić nazwy konta")
            "Zmieniono nazwę: ${account.name} → ${res.account?.name ?: trimmed}"
        }

    fun updateMusePassword(account: MuseAccount, password: String) =
        runAccountAction("muse:${account.name}") { cfg ->
            val clear = password.isEmpty()
            val res = api.updateMuseAccount(
                config = cfg,
                name = account.name,
                password = password.takeIf { !clear },
                clearPassword = clear,
            )
            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się zapisać hasła")
            if (clear) "Usunięto hasło dla ${account.name}" else "Zapisano hasło dla ${account.name}"
        }

    fun copyMusePasswordToClipboard(account: MuseAccount) {
        val config = _uiState.value.config
        if (!config.isConfigured) return
        val key = "muse:${account.name}"
        if (key in _uiState.value.busyKeys) return
        viewModelScope.launch {
            _uiState.update { it.copy(busyKeys = it.busyKeys + key) }
            try {
                val res = api.revealMusePassword(config, account.name)
                if (!res.ok || res.password.isNullOrEmpty()) {
                    throw IllegalStateException(res.error ?: "Brak zapisanego hasła dla ${account.name}")
                }
                val clipboard = getApplication<Application>()
                    .getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    ?: throw IllegalStateException("Schowek systemowy jest niedostępny")
                val clip = ClipData.newPlainText("Hasło Muse", res.password)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    clip.description.extras = PersistableBundle().apply {
                        putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                    }
                }
                clipboard.setPrimaryClip(clip)
                _uiState.update { it.copy(snackbarMessage = "Skopiowano hasło: ${account.name}") }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update { it.copy(snackbarMessage = e.message ?: "Nie udało się pobrać hasła") }
            } finally {
                _uiState.update { it.copy(busyKeys = it.busyKeys - key) }
            }
        }
    }

    fun importMuseSession(account: MuseAccount, rawJson: String) =
        runAccountAction("muse:${account.name}") { cfg ->
            val res = api.importMuseSession(cfg, account.name, rawJson, verify = true)
            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się zaimportować sesji")
            val count = res.imported?.cookieCount ?: 0
            "Zaimportowano sesję dla ${account.name} ($count cookies)"
        }

    fun refreshMuseOauth(account: MuseAccount) =
        runAccountAction("muse:${account.name}") { cfg ->
            val res = api.refreshMuseOauth(cfg, account.name)
            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się odświeżyć klucza API")
            val suffix = if (res.models.isNotEmpty()) " (${res.models.size} modeli)" else ""
            "Odświeżono Muse Code API dla ${account.name}$suffix"
        }

    fun startMuseOauth(account: MuseAccount) {
        val config = _uiState.value.config
        if (!config.isConfigured || _uiState.value.isMuseOauthBusy) return
        museOauthStartJob?.cancel()
        museOauthPollJob?.cancel()
        museOauthStartJob = viewModelScope.launch {
            _uiState.update { it.copy(isMuseOauthBusy = true, museOauthSession = null) }
            try {
                val res = api.startMuseOauth(config, account.name)
                val targetUrl = res.verificationUriComplete?.takeIf { it.isNotBlank() } ?: res.verificationUri
                if (!res.ok || res.flowId.isNullOrBlank() || res.userCode.isNullOrBlank() || !AgentLbApiClient.isSafeMetaOAuthUrl(targetUrl)) {
                    throw IllegalStateException(res.error ?: "Nieprawidłowa odpowiedź OAuth Meta")
                }
                if (_uiState.value.config.activeProfileId != config.activeProfileId) {
                    runCatching { api.cancelMuseOauth(config, account.name, res.flowId) }
                    return@launch
                }
                val session = MuseOauthSession(
                    accountName = account.name,
                    flowId = res.flowId,
                    userCode = res.userCode,
                    verificationUrl = targetUrl!!,
                    intervalSec = (res.intervalSec ?: 5).coerceIn(2, 30),
                )
                _uiState.update {
                    if (it.config.activeProfileId != config.activeProfileId) it
                    else it.copy(isMuseOauthBusy = false, museOauthSession = session)
                }
                startMuseOauthPolling(config, session)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update {
                    if (it.config.activeProfileId != config.activeProfileId) it
                    else it.copy(
                        isMuseOauthBusy = false,
                        snackbarMessage = e.message ?: "Błąd uruchamiania OAuth dla ${account.name}",
                    )
                }
            }
        }
    }

    private fun startMuseOauthPolling(config: ServerConfig, initial: MuseOauthSession) {
        museOauthPollJob?.cancel()
        museOauthPollJob = viewModelScope.launch {
            var intervalSec = initial.intervalSec.coerceIn(2, 30)
            while (isActive) {
                delay(intervalSec * 1000L)
                val cur = _uiState.value.museOauthSession ?: break
                if (cur.flowId != initial.flowId || _uiState.value.config.activeProfileId != config.activeProfileId) break
                val poll = try {
                    api.pollMuseOauth(config, cur.accountName, cur.flowId)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    intervalSec = (intervalSec + 2).coerceAtMost(15)
                    continue
                }
                when (poll.status) {
                    "authorized" -> {
                        val suffix = if (poll.models.isNotEmpty()) " (${poll.models.size} modeli)" else ""
                        _uiState.update {
                            if (it.museOauthSession?.flowId != initial.flowId) it
                            else it.copy(
                                museOauthSession = null,
                                isMuseOauthBusy = false,
                                snackbarMessage = "Połączono Muse Code API OAuth: ${cur.accountName}$suffix",
                            )
                        }
                        fetchSnapshot(config, showSpinner = false)
                        break
                    }
                    "pending" -> {
                        intervalSec = (poll.intervalSec ?: intervalSec).coerceIn(2, 30)
                    }
                    "denied", "expired" -> {
                        val msg = if (poll.status == "denied") {
                            "Odrzucono autoryzację OAuth dla ${cur.accountName}"
                        } else {
                            "Kod OAuth wygasł — uruchom ponownie"
                        }
                        _uiState.update {
                            if (it.museOauthSession?.flowId != initial.flowId) it
                            else it.copy(
                                museOauthSession = null,
                                isMuseOauthBusy = false,
                                snackbarMessage = msg,
                            )
                        }
                        break
                    }
                    else -> {
                        _uiState.update {
                            if (it.museOauthSession?.flowId != initial.flowId) it
                            else it.copy(
                                museOauthSession = null,
                                isMuseOauthBusy = false,
                                snackbarMessage = poll.error ?: "Błąd autoryzacji OAuth",
                            )
                        }
                        break
                    }
                }
            }
        }
    }

    fun cancelMuseOauth() {
        museOauthStartJob?.cancel()
        museOauthStartJob = null
        museOauthPollJob?.cancel()
        museOauthPollJob = null
        val config = _uiState.value.config
        val session = _uiState.value.museOauthSession
        _uiState.update { it.copy(museOauthSession = null, isMuseOauthBusy = false) }
        if (config.isConfigured && session != null) {
            viewModelScope.launch {
                runCatching { api.cancelMuseOauth(config, session.accountName, session.flowId) }
            }
        }
    }

    fun toggleMuseEnabled(account: MuseAccount) =
        runAccountAction("muse:${account.name}") { cfg ->
            val nextEnabled = !account.enabled
            val res = api.updateMuseAccount(cfg, account.name, enabled = nextEnabled)
            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się zmienić stanu konta Muse")
            if (nextEnabled) "Włączono ${account.name}" else "Wyłączono ${account.name}"
        }

    fun toggleMuseAutoApprove(account: MuseAccount) =
        runAccountAction("muse:${account.name}") { cfg ->
            val nextAuto = !account.autoApproveDriveTools
            val res = api.updateMuseAccount(cfg, account.name, autoApproveDriveTools = nextAuto)
            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się zmienić auto-zatwierdzania")
            if (nextAuto) "Włączono Auto-GD dla ${account.name}" else "Wyłączono Auto-GD dla ${account.name}"
        }

    fun updateMuseEmail(account: MuseAccount, email: String) =
        runAccountAction("muse:${account.name}") { cfg ->
            val trimmed = email.trim()
            val res = api.updateMuseAccount(
                config = cfg,
                name = account.name,
                email = trimmed.takeIf { it.isNotEmpty() },
                clearEmail = trimmed.isEmpty(),
            )
            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się zapisać e-maila")
            "Zaktualizowano e-mail dla ${account.name}"
        }

    fun updateMuseRegion(account: MuseAccount, vpnRegion: String) =
        runAccountAction("muse:${account.name}") { cfg ->
            val clean = vpnRegion.trim().lowercase()
            if (clean.isEmpty()) throw IllegalArgumentException("Wybierz region wyjściowy")
            val res = api.updateMuseAccount(cfg, account.name, vpnRegion = clean)
            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się zmienić regionu")
            "Zmieniono region dla ${account.name} na $clean"
        }

    fun deleteMuseAccount(account: MuseAccount) =
        runAccountAction("muse:${account.name}") { cfg ->
            val res = api.deleteMuseAccount(cfg, account.name)
            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się usunąć konta Muse")
            "Usunięto konto Muse: ${account.name}"
        }

    fun checkMuseAccount(account: MuseAccount, autoApprove: Boolean = false) =
        runAccountAction("muse:${account.name}") { cfg ->
            val res = api.checkMuseAccount(cfg, account.name, includeUsage = true, autoApprove = autoApprove)
            val probe = res.probe
            val gdText = when (probe?.googleDriveConnected) {
                true -> "GD OK"
                false -> "brak GD"
                null -> "GD ?"
            }
            val pctText = probe?.usage?.weeklyUsedPct?.let { "$it%" } ?: "—"
            if (res.ok) {
                "${account.name}: ${probe?.state ?: "OK"} · $pctText · $gdText"
            } else {
                "${account.name}: ${res.error ?: res.detail ?: probe?.detail ?: "błąd sprawdzenia"}"
            }
        }

    fun checkMuseDrive(account: MuseAccount) =
        runAccountAction("muse:${account.name}") { cfg ->
            val res = api.checkMuseDrive(cfg, account.name)
            val dc = res.driveCheck
            when {
                !res.ok -> "${account.name}: ${res.error ?: res.detail ?: "błąd sprawdzania GD"}"
                dc?.connected == true && !dc.email.isNullOrBlank() -> "${account.name}: GD połączony (${dc.email})"
                dc?.connected == true -> "${account.name}: GD połączony"
                dc?.connected == false -> "${account.name}: brak dostępu do Google Drive"
                else -> "${account.name}: sprawdzono Google Drive"
            }
        }

    fun renewMuseAccount(account: MuseAccount) =
        runAccountAction("muse:${account.name}") { cfg ->
            val res = try {
                api.renewMuseAccount(cfg, account.name)
            } catch (e: AgentLbApiException) {
                if (e.httpStatus == 404) {
                    _uiState.update { it.copy(museRenewUnsupported = true) }
                }
                throw e
            }
            when {
                res.ok && res.recoveredWithoutOtp -> "${account.name}: sesja nadal aktywna (odzyskana bez OTP)"
                res.ok -> "${account.name}: odnowiono sesję automatycznie"
                else -> "${account.name}: ${res.error ?: res.detail ?: "nie udało się odnowić sesji"}"
            }
        }

    fun renewExpiredMuseAccounts() =
        runAccountAction("muse:renew-expired") { cfg ->
            val res = try {
                api.renewExpiredMuseAccounts(cfg, async = true)
            } catch (e: AgentLbApiException) {
                if (e.httpStatus == 404) {
                    _uiState.update { it.copy(museRenewUnsupported = true) }
                }
                throw e
            }
            when {
                !res.ok -> res.error ?: "Nie udało się uruchomić odnawiania"
                res.started -> "Uruchomiono odnawianie ${res.total} kont Muse w tle"
                res.total == 0 -> "Brak wygasłych kont Muse kwalifikujących się do auto-odnawiania"
                else -> "Odnowiono Muse: ${res.renewed}/${res.total}" +
                    if (res.failed > 0) " (${res.failed} błędów)" else ""
            }
        }

    fun checkAllMuseAccounts() =
        runAccountAction("muse:check-all") { cfg ->
            val res = api.checkAllMuseAccounts(cfg)
            "Sprawdzono Muse: ${res.succeeded}/${res.total} OK" +
                if (res.failed > 0) " (${res.failed} błędów)" else ""
        }

    fun setMuseTokenLimit(account: MuseAccount, report: Boolean) =
        runAccountAction("muse:${account.name}") { cfg ->
            val action = if (report) "report" else "clear"
            val res = api.setMuseTokenLimit(cfg, account.name, action = action)
            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się zaktualizować limitu Muse")
            if (report) "Zgłoszono limit tokenów dla ${account.name}" else "Wyczyszczono limit tokenów dla ${account.name}"
        }

    fun sendMusePrompt(accountName: String?, prompt: String) =
        runAccountAction("muse:send:${accountName ?: "auto"}") { cfg ->
            val res = api.sendMuseMessage(cfg, accountName, prompt)
            val target = res.account ?: accountName ?: "auto"
            if (res.ok) {
                "$target: ${res.displayReply.take(140)}"
            } else {
                "$target: ${res.error ?: "błąd wysyłki"}"
            }
        }

    fun broadcastMusePrompt(prompt: String) =
        runAccountAction("muse:broadcast") { cfg ->
            val res = api.broadcastMuseMessage(cfg, prompt)
            "Broadcast Muse: ${res.succeeded}/${res.total} dostarczono" +
                if (res.failed > 0) " (${res.failed} błędów)" else ""
        }

    fun startMuseLogin(account: MuseAccount) {
        val config = _uiState.value.config
        if (!config.isConfigured || _uiState.value.isMuseLoginBusy) return
        viewModelScope.launch {
            _uiState.update { it.copy(isMuseLoginBusy = true) }
            try {
                val res = api.startMuseLoginSession(config, account.name)
                if (!res.ok || res.sessionId.isNullOrBlank() || !AgentLbApiClient.isSafeTailscaleNoVncUrl(res.novncUrl)) {
                    throw IllegalStateException(res.error ?: "Nieprawidłowy lub niebezpieczny adres noVNC Tailscale")
                }
                if (_uiState.value.config.activeProfileId != config.activeProfileId) {
                    runCatching { api.cancelMuseLoginSession(config, account.name, res.sessionId) }
                    return@launch
                }
                _uiState.update {
                    if (it.config.activeProfileId != config.activeProfileId) {
                        it
                    } else {
                        it.copy(
                            isMuseLoginBusy = false,
                            museLoginSession = MuseLoginSession(
                                accountName = account.name,
                                sessionId = res.sessionId,
                                novncUrl = res.novncUrl!!,
                                expiresAt = res.expiresAt,
                                regionId = res.regionId,
                                egressIp = res.egressIp,
                                egressCountry = res.egressCountry,
                            ),
                        )
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update {
                    if (it.config.activeProfileId != config.activeProfileId) {
                        it
                    } else {
                        it.copy(
                            isMuseLoginBusy = false,
                            snackbarMessage = e.message ?: "Błąd uruchamiania noVNC dla ${account.name}",
                        )
                    }
                }
            }
        }
    }

    fun completeMuseLogin() {
        val config = _uiState.value.config
        val session = _uiState.value.museLoginSession ?: return
        if (!config.isConfigured || _uiState.value.isMuseLoginBusy) return
        viewModelScope.launch {
            _uiState.update { it.copy(isMuseLoginBusy = true) }
            try {
                val res = api.completeMuseLoginSession(config, session.accountName, session.sessionId)
                if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się zapisać sesji Muse")
                if (_uiState.value.config.activeProfileId != config.activeProfileId) return@launch
                _uiState.update {
                    if (it.config.activeProfileId != config.activeProfileId) {
                        it
                    } else {
                        it.copy(
                            isMuseLoginBusy = false,
                            museLoginSession = null,
                            snackbarMessage = "Zapisano sesję Muse: ${session.accountName}",
                        )
                    }
                }
                fetchSnapshot(config, showSpinner = false)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update {
                    if (it.config.activeProfileId != config.activeProfileId) {
                        it
                    } else {
                        it.copy(
                            isMuseLoginBusy = false,
                            snackbarMessage = e.message ?: "Błąd zapisywania sesji Muse",
                        )
                    }
                }
            }
        }
    }

    fun cancelMuseLogin() {
        val config = _uiState.value.config
        val session = _uiState.value.museLoginSession
        _uiState.update { it.copy(museLoginSession = null, isMuseLoginBusy = false) }
        if (config.isConfigured && session != null) {
            viewModelScope.launch {
                runCatching { api.cancelMuseLoginSession(config, session.accountName, session.sessionId) }
            }
        }
    }

    fun sendChat(provider: String, account: String?, model: String?, effort: String?, message: String) {
        val config = _uiState.value.config
        val trimmed = message.trim()
        if (!config.isConfigured || trimmed.isBlank() || _uiState.value.isSendingChat) return

        chatJob = viewModelScope.launch {
            _uiState.update { it.copy(isSendingChat = true) }
            try {
                val entry = if (provider == "muse") {
                    val res = api.sendMuseMessage(config, account?.takeIf { it.isNotBlank() }, trimmed)
                    ChatEntry(
                        id = System.currentTimeMillis(),
                        provider = "muse",
                        accountLabel = res.account ?: account ?: "auto",
                        modelLabel = res.vpnRegion ?: "direct",
                        prompt = trimmed,
                        reply = res.displayReply,
                        ok = res.ok,
                        durationMs = res.latencyMs,
                        totalTokens = null,
                    )
                } else {
                    val response = api.sendTestChat(
                        config,
                        TestChatRequest(
                            provider = provider,
                            account = account?.takeIf { it.isNotBlank() },
                            model = model?.takeIf { it.isNotBlank() },
                            message = trimmed,
                            effort = effort,
                        ),
                    )
                    ChatEntry(
                        id = System.currentTimeMillis(),
                        provider = response.provider ?: provider,
                        accountLabel = response.account ?: account ?: "auto",
                        modelLabel = response.model ?: model ?: "domyślny",
                        prompt = trimmed,
                        reply = if (response.ok) {
                            response.reply.orEmpty().ifBlank { "(pusta odpowiedź)" }
                        } else {
                            response.error ?: "Błąd HTTP ${response.status ?: 500}"
                        },
                        ok = response.ok,
                        durationMs = response.durationMs,
                        totalTokens = response.usage?.totalTokens,
                    )
                }
                _uiState.update {
                    it.copy(
                        isSendingChat = false,
                        chatEntries = listOf(entry) + it.chatEntries.take(29),
                    )
                }
                fetchSnapshot(config, showSpinner = false)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val entry = ChatEntry(
                    id = System.currentTimeMillis(),
                    provider = provider,
                    accountLabel = account ?: "auto",
                    modelLabel = model ?: "domyślny",
                    prompt = trimmed,
                    reply = e.message ?: "Błąd połączenia z serwerem",
                    ok = false,
                    durationMs = null,
                    totalTokens = null,
                )
                _uiState.update {
                    it.copy(
                        isSendingChat = false,
                        chatEntries = listOf(entry) + it.chatEntries.take(29),
                    )
                }
            }
        }
    }

    fun checkForUpdates(manual: Boolean = true) {
        if (_uiState.value.update.isChecking || _uiState.value.update.isDownloading) return
        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    update = it.update.copy(
                        isChecking = true,
                        errorMessage = null,
                        statusMessage = if (manual) "Sprawdzanie nowych wydań na GitHub…" else it.update.statusMessage,
                    ),
                )
            }
            try {
                val found = updater.checkForUpdate()
                val now = System.currentTimeMillis()
                _uiState.update { state ->
                    val prev = state.update
                    val keepDownloaded = found != null && prev.downloadedVersionTag == found.tagName
                    val nextUpdate = prev.copy(
                        isChecking = false,
                        availableUpdate = found,
                        downloadedApkPath = if (keepDownloaded) prev.downloadedApkPath else null,
                        downloadedVersionTag = if (keepDownloaded) prev.downloadedVersionTag else null,
                        dismissedTag = if (manual) null else prev.dismissedTag,
                        lastCheckedMs = now,
                        statusMessage = when {
                            found != null -> "Dostępna nowa wersja: ${found.versionName} (${found.tagName})"
                            manual -> "Masz najnowszą wersję (${prev.currentVersion})"
                            else -> null
                        },
                        errorMessage = null,
                    )
                    state.copy(
                        update = nextUpdate,
                        snackbarMessage = if (manual) nextUpdate.statusMessage else state.snackbarMessage,
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                _uiState.update { state ->
                    state.copy(
                        update = state.update.copy(
                            isChecking = false,
                            errorMessage = if (manual) (e.message ?: "Nie udało się sprawdzić aktualizacji") else null,
                            statusMessage = if (manual) null else state.update.statusMessage,
                        ),
                        snackbarMessage = if (manual) (e.message ?: "Błąd sprawdzania aktualizacji") else state.snackbarMessage,
                    )
                }
            }
        }
    }

    fun dismissUpdateBanner() {
        val tag = _uiState.value.update.availableUpdate?.tagName ?: return
        _uiState.update { it.copy(update = it.update.copy(dismissedTag = tag)) }
    }

    fun downloadAndInstallUpdate() {
        val currentUpdate = _uiState.value.update
        val target = currentUpdate.availableUpdate ?: return
        if (currentUpdate.isDownloading) return

        if (currentUpdate.hasVerifiedDownloadForAvailable) {
            installDownloadedUpdate()
            return
        }

        if (!target.canInAppInstall) {
            val msg = "Wydanie ${target.tagName} nie ma pliku .sha256 — otwórz release na GitHub"
            _uiState.update {
                it.copy(
                    update = it.update.copy(errorMessage = msg),
                    snackbarMessage = msg,
                )
            }
            return
        }

        updateDownloadJob?.cancel()
        updateDownloadJob = viewModelScope.launch {
            _uiState.update {
                it.copy(
                    update = it.update.copy(
                        isDownloading = true,
                        downloadProgress = 0f,
                        errorMessage = null,
                        statusMessage = "Pobieranie ${target.apkName} i weryfikacja SHA-256…",
                    ),
                )
            }
            try {
                val apkFile = updater.downloadVerifiedApk(
                    update = target,
                    updatesDir = ApkInstaller.updatesDir(getApplication()),
                    onProgress = { progress ->
                        _uiState.update { state ->
                            state.copy(update = state.update.copy(downloadProgress = progress))
                        }
                    },
                )
                _uiState.update {
                    it.copy(
                        update = it.update.copy(
                            isDownloading = false,
                            downloadProgress = 1f,
                            downloadedApkPath = apkFile.absolutePath,
                            downloadedVersionTag = target.tagName,
                            statusMessage = "Zweryfikowano SHA-256 (${target.versionName})",
                            errorMessage = null,
                        ),
                    )
                }
                triggerApkInstaller(apkFile, target.versionName)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val msg = e.message ?: "Nie udało się pobrać aktualizacji"
                _uiState.update {
                    it.copy(
                        update = it.update.copy(
                            isDownloading = false,
                            downloadProgress = null,
                            errorMessage = msg,
                            statusMessage = null,
                        ),
                        snackbarMessage = msg,
                    )
                }
            }
        }
    }

    fun installDownloadedUpdate() {
        val state = _uiState.value.update
        val path = state.downloadedApkPath
        val versionLabel = state.availableUpdate?.versionName ?: state.downloadedVersionTag ?: "nowa wersja"
        if (path.isNullOrBlank()) {
            downloadAndInstallUpdate()
            return
        }
        triggerApkInstaller(File(path), versionLabel)
    }

    private fun triggerApkInstaller(apkFile: File, versionLabel: String) {
        when (ApkInstaller.launchInstaller(getApplication(), apkFile)) {
            InstallLaunchResult.LAUNCHED -> {
                val msg = "Otwarto instalator Androida ($versionLabel)"
                _uiState.update {
                    it.copy(
                        update = it.update.copy(statusMessage = msg, errorMessage = null),
                        snackbarMessage = msg,
                    )
                }
            }
            InstallLaunchResult.PERMISSION_REQUIRED -> {
                val msg = "Włącz „Zezwalaj z tego źródła” w Ustawieniach, a następnie wróć i stuknij „Zainstaluj”"
                _uiState.update {
                    it.copy(
                        update = it.update.copy(statusMessage = msg, errorMessage = null),
                        snackbarMessage = msg,
                    )
                }
            }
            InstallLaunchResult.FILE_MISSING -> {
                val msg = "Plik aktualizacji wygasł — pobierz ponownie"
                _uiState.update {
                    it.copy(
                        update = it.update.copy(
                            downloadedApkPath = null,
                            downloadedVersionTag = null,
                            downloadProgress = null,
                            errorMessage = msg,
                        ),
                        snackbarMessage = msg,
                    )
                }
            }
            InstallLaunchResult.ERROR -> {
                val msg = "Nie udało się uruchomić instalatora APK"
                _uiState.update {
                    it.copy(
                        update = it.update.copy(errorMessage = msg),
                        snackbarMessage = msg,
                    )
                }
            }
        }
    }
}
