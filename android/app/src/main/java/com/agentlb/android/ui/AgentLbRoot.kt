package com.agentlb.android.ui

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Chat
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.SmartToy
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material.icons.rounded.Timeline
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.agentlb.android.core.AppUpdateManager
import com.agentlb.android.core.InspectorAccountFilter
import com.agentlb.android.ui.theme.AgentLbColors

private enum class AppTab(val label: String, val icon: ImageVector) {
    FLEET("Flota", Icons.Rounded.Dns),
    AGY("AGY", Icons.Rounded.AutoAwesome),
    MUSE("Muse", Icons.Rounded.SmartToy),
    INSPECTOR("Logi", Icons.Rounded.Timeline),
    CHAT("Czat", Icons.Rounded.Chat),
    SETTINGS("Serwer", Icons.Rounded.Settings),
}

private enum class SettingsDestination {
    HOME,
    USERS,
    CLIENT_GROUPS,
    VAULT,
    PHONE_AGENT,
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AgentLbRoot(vm: AgentLbViewModel = viewModel()) {
    val state by vm.uiState.collectAsState()
    val snackbarHostState = remember { SnackbarHostState() }
    var selectedTab by rememberSaveable { mutableIntStateOf(0) }
    var settingsDestination by rememberSaveable { mutableStateOf(SettingsDestination.HOME) }
    var addingServer by rememberSaveable { mutableStateOf(false) }
    var lastClosedConnectSeq by rememberSaveable { mutableIntStateOf(state.connectSuccessSeq) }

    LaunchedEffect(state.snackbarMessage) {
        val msg = state.snackbarMessage
        if (!msg.isNullOrBlank()) {
            snackbarHostState.showSnackbar(msg)
            vm.consumeSnackbar()
        }
    }

    LaunchedEffect(state.connectSuccessSeq) {
        if (state.connectSuccessSeq != lastClosedConnectSeq) {
            lastClosedConnectSeq = state.connectSuccessSeq
            addingServer = false
        }
    }

    if (!state.config.isConfigured || addingServer) {
        Scaffold(
            containerColor = AgentLbColors.Background,
            snackbarHost = { SnackbarHost(snackbarHostState) },
        ) { innerPadding ->
            ConnectScreen(
                initialUrl = if (addingServer) "" else state.config.baseUrl,
                isConnecting = state.isConnecting,
                error = state.connectionError,
                onConnect = vm::connect,
                onCancel = if (addingServer && state.config.isConfigured) {
                    {
                        vm.clearConnectionError()
                        addingServer = false
                    }
                } else {
                    null
                },
                modifier = Modifier.padding(innerPadding),
            )
        }
        return
    }

    val currentTab = AppTab.entries[selectedTab.coerceIn(0, AppTab.entries.lastIndex)]
    BackHandler(enabled = currentTab == AppTab.SETTINGS && settingsDestination != SettingsDestination.HOME) {
        settingsDestination = SettingsDestination.HOME
    }
    val context = LocalContext.current
    val agyProblemCount = state.agy?.accounts?.count { it.enabled && it.isRestricted } ?: 0
    val museProblemCount = state.muse?.accounts?.count { it.hasProblem } ?: 0
    val poolProblemCount = state.status?.accounts?.count {
        !it.disabled && (it.unavailable != null || it.status == "error" || it.status == "auth")
    } ?: 0
    val firingServerAlertsCount = state.serverAlerts?.alerts?.count { it.firing } ?: 0
    val hasUpdateBadge = state.update.availableUpdate != null

    val openInspector: (String, String, String) -> Unit = { id, name, provider ->
        vm.setInspectorAccountFilter(InspectorAccountFilter(id, name, provider))
        selectedTab = AppTab.INSPECTOR.ordinal
    }

    LaunchedEffect(currentTab, state.config.activeProfileId, state.connectSuccessSeq, state.inspectorAccountFilter) {
        if (currentTab == AppTab.INSPECTOR && state.config.isConfigured) {
            vm.refreshInspector(showSpinner = state.inspectorEvents.isEmpty())
        }
    }

    Scaffold(
        containerColor = AgentLbColors.Background,
        snackbarHost = { SnackbarHost(snackbarHostState) },
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text(
                            text = when (currentTab) {
                                AppTab.FLEET -> "Agent LB · Flota"
                                AppTab.AGY -> "Agent LB · AGY Google"
                                AppTab.MUSE -> "Agent LB · Flota Muse"
                                AppTab.INSPECTOR -> "Agent LB · Inspektor"
                                AppTab.CHAT -> "Agent LB · Czat testowy"
                                AppTab.SETTINGS -> when (settingsDestination) {
                                    SettingsDestination.HOME -> "Agent LB · Serwer"
                                    SettingsDestination.USERS -> "Agent LB · Użytkownicy"
                                    SettingsDestination.CLIENT_GROUPS -> "Agent LB · Grupy klientów"
                                    SettingsDestination.VAULT -> "Agent LB · 1Password"
                                    SettingsDestination.PHONE_AGENT -> "Agent LB · Agent na telefonie"
                                }
                            },
                        )
                        Text(
                            text = state.config.serverName,
                            style = MaterialTheme.typography.labelSmall,
                            color = AgentLbColors.AccentBlue,
                        )
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = AgentLbColors.Surface,
                    titleContentColor = AgentLbColors.TextPrimary,
                ),
                actions = {
                    IconButton(
                        onClick = {
                            vm.refreshNow()
                            if (currentTab == AppTab.INSPECTOR) {
                                vm.refreshInspector(showSpinner = true)
                            }
                        },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Refresh,
                            contentDescription = "Odśwież",
                            tint = AgentLbColors.AccentBlue,
                        )
                    }
                },
            )
        },
        bottomBar = {
            NavigationBar(containerColor = AgentLbColors.Surface) {
                AppTab.entries.forEachIndexed { index, tab ->
                    val badgeCount = when (tab) {
                        AppTab.FLEET -> poolProblemCount
                        AppTab.AGY -> agyProblemCount
                        AppTab.MUSE -> museProblemCount
                        AppTab.INSPECTOR -> firingServerAlertsCount
                        AppTab.SETTINGS -> if (hasUpdateBadge) 1 else 0
                        else -> 0
                    }
                    val badgeColor = when (tab) {
                        AppTab.SETTINGS -> AgentLbColors.AccentBlue
                        AppTab.INSPECTOR -> AgentLbColors.WarningAmber
                        AppTab.MUSE -> if (state.muse?.accounts?.any { it.enabled && (it.state == "login_required" || it.state == "vpn_unavailable") } == true) {
                            AgentLbColors.ErrorRed
                        } else {
                            AgentLbColors.WarningAmber
                        }
                        else -> AgentLbColors.ErrorRed
                    }
                    NavigationBarItem(
                        selected = selectedTab == index,
                        onClick = {
                            if (tab == AppTab.SETTINGS && selectedTab == index) {
                                settingsDestination = SettingsDestination.HOME
                            } else if (tab != AppTab.SETTINGS) {
                                settingsDestination = SettingsDestination.HOME
                            }
                            selectedTab = index
                        },
                        label = {
                            Text(
                                text = tab.label,
                                maxLines = 1,
                                softWrap = false,
                                overflow = TextOverflow.Ellipsis,
                            )
                        },
                        icon = {
                            if (badgeCount > 0) {
                                BadgedBox(
                                    badge = {
                                        Badge(containerColor = badgeColor) {
                                            Text(if (tab == AppTab.SETTINGS) "↑" else badgeCount.toString())
                                        }
                                    },
                                ) {
                                    Icon(tab.icon, contentDescription = tab.label)
                                }
                            } else {
                                Icon(tab.icon, contentDescription = tab.label)
                            }
                        },
                    )
                }
            }
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            val update = state.update.availableUpdate
            if (update != null && update.tagName != state.update.dismissedTag) {
                UpdateAvailableBanner(
                    updateState = state.update,
                    onInstallOrDownload = {
                        if (state.update.hasVerifiedDownloadForAvailable) {
                            vm.installDownloadedUpdate()
                        } else if (update.canInAppInstall) {
                            vm.downloadAndInstallUpdate()
                        } else if (AppUpdateManager.isTrustedGitHubUrl(update.htmlUrl)) {
                            runCatching {
                                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(update.htmlUrl)))
                            }
                        }
                    },
                    onDismiss = vm::dismissUpdateBanner,
                )
            }

            Box(modifier = Modifier.weight(1f)) {
                when (currentTab) {
                    AppTab.FLEET -> FleetScreen(
                        state = state,
                        api = vm.api,
                        onRefresh = vm::refreshNow,
                        onTestFleet = vm::runFleetHealthCheck,
                        onTestAccount = vm::testPoolAccount,
                        onProbeAccount = vm::probePoolAccount,
                        onToggleAccount = vm::togglePoolAccount,
                        onPromoteAccount = vm::promotePoolAccount,
                        onResetCb = vm::resetPoolCircuitBreaker,
                        onStartRelogin = vm::startPoolRelogin,
                        onSubmitRelogin = vm::submitPoolRelogin,
                        onCancelRelogin = vm::cancelPoolRelogin,
                        onOpenClientGroups = {
                            settingsDestination = SettingsDestination.CLIENT_GROUPS
                            selectedTab = AppTab.SETTINGS.ordinal
                        },
                        onShowMessage = vm::showSnackbar,
                        onOpenInspector = openInspector,
                    )
                    AppTab.AGY -> AgyScreen(
                        state = state,
                        onRefresh = vm::refreshNow,
                        onCheckPool = vm::checkAgyPool,
                        onStartLogin = vm::startAgyLogin,
                        onSubmitLogin = vm::submitAgyLogin,
                        onCancelLogin = vm::cancelAgyLogin,
                        onTestAccount = vm::testAgyAccountFull,
                        onTogglePin = vm::toggleAgyPin,
                        onToggleEnabled = vm::toggleAgyEnabled,
                        onClearQuota = vm::clearAgyQuota,
                        onClearHealth = vm::clearAgyHealth,
                        onOpenInspector = { id, name -> openInspector(id, name, "agy") },
                    )
                    AppTab.MUSE -> MuseScreen(
                        state = state,
                        onRefresh = vm::refreshNow,
                        onCheckAll = vm::checkAllMuseAccounts,
                        onRenewExpired = vm::renewExpiredMuseAccounts,
                        onAddAccount = vm::addMuseAccount,
                        onCheckAccount = vm::checkMuseAccount,
                        onCheckDrive = vm::checkMuseDrive,
                        onRenewAccount = vm::renewMuseAccount,
                        onSendPrompt = vm::sendMusePrompt,
                        onBroadcastPrompt = vm::broadcastMusePrompt,
                        onStartLogin = vm::startMuseLogin,
                        onCompleteLogin = vm::completeMuseLogin,
                        onCancelLogin = vm::cancelMuseLogin,
                        onStartOauth = vm::startMuseOauth,
                        onCancelOauth = vm::cancelMuseOauth,
                        onRefreshOauth = vm::refreshMuseOauth,
                        onImportSession = vm::importMuseSession,
                        onToggleEnabled = vm::toggleMuseEnabled,
                        onToggleAutoApprove = vm::toggleMuseAutoApprove,
                        onRenameAccount = vm::renameMuseAccount,
                        onUpdateEmail = vm::updateMuseEmail,
                        onUpdatePassword = vm::updateMusePassword,
                        onUpdateRegion = vm::updateMuseRegion,
                        onCopyPassword = vm::copyMusePasswordToClipboard,
                        onSetTokenLimit = vm::setMuseTokenLimit,
                        onDeleteAccount = vm::deleteMuseAccount,
                    )
                    AppTab.INSPECTOR -> InspectorScreen(
                        state = state,
                        onSelectAccount = vm::setInspectorAccountFilter,
                        onRefresh = {
                            vm.refreshNow()
                            vm.refreshInspector(showSpinner = true)
                        },
                    )
                    AppTab.CHAT -> key(state.config.activeProfile) {
                        TestChatScreen(
                            state = state,
                            fetchModels = { vm.api.fetchChatModels(state.config) },
                            onSend = vm::sendChat,
                        )
                    }
                    AppTab.SETTINGS -> when (settingsDestination) {
                        SettingsDestination.HOME -> SettingsScreen(
                            state = state,
                            onAddServer = {
                                vm.clearConnectionError()
                                addingServer = true
                            },
                            onSwitchServer = vm::switchProfile,
                            onDeleteServer = vm::deleteProfile,
                            onSaveSettings = vm::updateSettings,
                            onToggleDrain = vm::toggleDrain,
                            onRestartServer = vm::restartServer,
                            onDisconnectAll = vm::disconnectAll,
                            onCheckForUpdates = { vm.checkForUpdates(manual = true) },
                            onDownloadAndInstallUpdate = vm::downloadAndInstallUpdate,
                            onInstallDownloadedUpdate = vm::installDownloadedUpdate,
                            onExportBilling = vm::exportBillingReport,
                            onOpenUsers = { settingsDestination = SettingsDestination.USERS },
                            onOpenClientGroups = { settingsDestination = SettingsDestination.CLIENT_GROUPS },
                            onOpenVault = { settingsDestination = SettingsDestination.VAULT },
                            onOpenPhoneAgent = { settingsDestination = SettingsDestination.PHONE_AGENT },
                        )
                        SettingsDestination.USERS -> UsersScreen(
                            config = state.config,
                            api = vm.api,
                            onBack = { settingsDestination = SettingsDestination.HOME },
                        )
                        SettingsDestination.CLIENT_GROUPS -> ClientGroupsScreen(
                            config = state.config,
                            api = vm.api,
                            onBack = { settingsDestination = SettingsDestination.HOME },
                            onAccountsChanged = vm::refreshNow,
                        )
                        SettingsDestination.VAULT -> VaultScreen(
                            config = state.config,
                            api = vm.api,
                            onBack = { settingsDestination = SettingsDestination.HOME },
                            onAccountsChanged = vm::refreshNow,
                            onStartOAuth = { provider ->
                                if (provider == "agy") {
                                    settingsDestination = SettingsDestination.HOME
                                    selectedTab = AppTab.AGY.ordinal
                                    vm.startAgyLogin()
                                } else if (provider == "muse") {
                                    settingsDestination = SettingsDestination.HOME
                                    selectedTab = AppTab.MUSE.ordinal
                                }
                            },
                        )
                        SettingsDestination.PHONE_AGENT -> PhoneAgentScreen(
                            config = state.config,
                            api = vm.api,
                            onBack = { settingsDestination = SettingsDestination.HOME },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun UpdateAvailableBanner(
    updateState: UpdateUiState,
    onInstallOrDownload: () -> Unit,
    onDismiss: () -> Unit,
) {
    val update = updateState.availableUpdate ?: return
    Card(
        colors = CardDefaults.cardColors(containerColor = AgentLbColors.SurfaceVariant),
        border = BorderStroke(1.dp, AgentLbColors.AccentBlue),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 8.dp),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.SystemUpdate,
                    contentDescription = null,
                    tint = AgentLbColors.AccentBlue,
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "Nowa wersja ${update.versionName}",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = when {
                            updateState.isDownloading -> "Pobieranie i weryfikacja SHA-256…"
                            updateState.hasVerifiedDownloadForAvailable -> "Gotowa do instalacji (SHA-256 OK)"
                            update.canInAppInstall -> "${update.apkName} · zweryfikowana SHA-256"
                            else -> "Dostępna na GitHub Releases"
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
                TextButton(
                    onClick = onInstallOrDownload,
                    enabled = !updateState.isDownloading,
                ) {
                    Text(
                        text = when {
                            updateState.hasVerifiedDownloadForAvailable -> "Zainstaluj"
                            update.canInAppInstall -> "Aktualizuj"
                            else -> "Otwórz"
                        },
                        color = AgentLbColors.AccentBlue,
                        fontWeight = FontWeight.Bold,
                    )
                }
                if (!updateState.isDownloading) {
                    IconButton(onClick = onDismiss) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Ukryj powiadomienie",
                            tint = AgentLbColors.TextMuted,
                        )
                    }
                }
            }
            if (updateState.isDownloading) {
                val progress = updateState.downloadProgress
                if (progress != null) {
                    LinearProgressIndicator(
                        progress = { progress.coerceIn(0f, 1f) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                } else {
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }
            }
        }
    }
}
