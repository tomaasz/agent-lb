package com.agentlb.android.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.CapacitySeverity
import com.agentlb.android.core.FleetCapacity
import com.agentlb.android.core.PoolAccount
import com.agentlb.android.core.capacityPillText
import com.agentlb.android.core.capacitySeverity
import com.agentlb.android.core.tierPillText
import com.agentlb.android.ui.theme.AgentLbColors
import kotlin.math.roundToInt

private val CRITICAL_FORECAST_STATUSES = setOf("critical", "exhausted")

private enum class FleetProviderFilter(val label: String) {
    ALL("Wszystkie"),
    CLAUDE("Claude"),
    CODEX("Codex"),
    GROK("Grok"),
    BYOK("BYOK"),
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun FleetScreen(
    state: AgentLbUiState,
    api: AgentLbApiClient,
    onRefresh: () -> Unit,
    onTestFleet: () -> Unit,
    onTestAccount: (PoolAccount) -> Unit,
    onProbeAccount: (PoolAccount) -> Unit,
    onToggleAccount: (PoolAccount) -> Unit,
    onPromoteAccount: (PoolAccount) -> Unit,
    onResetCb: (PoolAccount) -> Unit,
    onStartRelogin: (PoolAccount) -> Unit,
    onSubmitRelogin: (String) -> Unit,
    onCancelRelogin: () -> Unit,
    onOpenClientGroups: () -> Unit,
    onShowMessage: (String) -> Unit,
    onOpenInspector: (accountId: String, name: String, provider: String) -> Unit,
) {
    val context = LocalContext.current
    var query by rememberSaveable { mutableStateOf("") }
    var onlyProblems by rememberSaveable { mutableStateOf(false) }
    var onlyRestricted by rememberSaveable { mutableStateOf(false) }
    var providerFilterName by rememberSaveable { mutableStateOf(FleetProviderFilter.ALL.name) }
    val providerFilter = remember(providerFilterName) {
        FleetProviderFilter.entries.firstOrNull { it.name == providerFilterName } ?: FleetProviderFilter.ALL
    }

    var showAddApiKeyDialog by rememberSaveable { mutableStateOf(false) }
    var editApiKeyAccount by remember { mutableStateOf<PoolAccount?>(null) }
    var accessDialogAccount by remember { mutableStateOf<PoolAccount?>(null) }
    val isAdmin = state.sessionRole == null || state.sessionRole == "admin"

    val reloginSession = state.poolReloginSession
    if (reloginSession != null) {
        var authCode by rememberSaveable(reloginSession.state) { mutableStateOf("") }
        val providerTitle = if (reloginSession.provider == "codex") "OpenAI Codex" else "Claude.ai"
        AlertDialog(
            onDismissRequest = onCancelRelogin,
            title = { Text("Ponowne logowanie: ${reloginSession.accountName}") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (reloginSession.deadRefreshToken) {
                        Text(
                            text = "Token odświeżania wygasł (invalid_grant). Auto-naprawa jest wstrzymana do ponownego logowania OAuth.",
                            style = MaterialTheme.typography.bodySmall,
                            color = AgentLbColors.ErrorRed,
                        )
                    }
                    Text(
                        text = "1. Otwórz oficjalną stronę $providerTitle w przeglądarce i zaloguj się na konto ${reloginSession.accountName}.\n2. Skopiuj kod autoryzacyjny lub cały URL callback i wklej poniżej.",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                    OutlinedButton(
                        onClick = {
                            if (AgentLbApiClient.isSafeProviderOAuthUrl(reloginSession.authUrl, reloginSession.provider)) {
                                runCatching {
                                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(reloginSession.authUrl)))
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Otwórz logowanie $providerTitle")
                    }
                    OutlinedTextField(
                        value = authCode,
                        onValueChange = { authCode = it },
                        label = { Text("Kod lub URL callback") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(
                    onClick = { onSubmitRelogin(authCode) },
                    enabled = authCode.isNotBlank() && !state.isPoolReloginBusy,
                ) {
                    Text(if (state.isPoolReloginBusy) "Zapisywanie…" else "Odnów sesję")
                }
            },
            dismissButton = {
                TextButton(onClick = onCancelRelogin) {
                    Text("Anuluj")
                }
            },
        )
    }

    if (showAddApiKeyDialog) {
        ApiKeyAccountDialog(
            existing = null,
            config = state.config,
            api = api,
            onDismiss = { showAddApiKeyDialog = false },
            onSaved = { msg ->
                showAddApiKeyDialog = false
                onShowMessage(msg)
                onRefresh()
            },
        )
    }

    editApiKeyAccount?.let { target ->
        ApiKeyAccountDialog(
            existing = target,
            config = state.config,
            api = api,
            onDismiss = { editApiKeyAccount = null },
            onSaved = { msg ->
                editApiKeyAccount = null
                onShowMessage(msg)
                onRefresh()
            },
        )
    }

    accessDialogAccount?.let { target ->
        ProfileAccessDialog(
            account = target,
            config = state.config,
            api = api,
            onDismiss = { accessDialogAccount = null },
            onSaved = { msg ->
                accessDialogAccount = null
                onShowMessage(msg)
                onRefresh()
            },
            onOpenClientGroups = onOpenClientGroups,
        )
    }

    val status = state.status
    val allAccounts = status?.accounts.orEmpty()
    val filteredAccounts = allAccounts.filter { acc ->
        val matchesQuery = query.isBlank() ||
            acc.name.contains(query, ignoreCase = true) ||
            (acc.email?.contains(query, ignoreCase = true) == true) ||
            (acc.effectiveUpstreamLabel?.contains(query, ignoreCase = true) == true) ||
            (acc.preset?.contains(query, ignoreCase = true) == true) ||
            (acc.defaultModel?.contains(query, ignoreCase = true) == true)
        val hasProblem = !acc.disabled && (acc.unavailable != null || acc.status == "error" || acc.status == "auth" || acc.deadRefreshToken || acc.needsRelogin)
        val matchesProvider = when (providerFilter) {
            FleetProviderFilter.ALL -> true
            FleetProviderFilter.CLAUDE -> !acc.isGrok && acc.provider == "anthropic"
            FleetProviderFilter.CODEX -> !acc.isGrok && acc.provider == "codex"
            FleetProviderFilter.GROK -> acc.isGrok
            FleetProviderFilter.BYOK -> acc.isByokOrCustom
        }
        matchesQuery &&
            matchesProvider &&
            (!onlyProblems || hasProblem) &&
            (!onlyRestricted || acc.restrictedAccess)
    }
    val claudeAccounts = filteredAccounts.filter { !it.isGrok && it.provider == "anthropic" }
    val codexAccounts = filteredAccounts.filter { !it.isGrok && it.provider == "codex" }
    val grokAccounts = filteredAccounts.filter { it.isGrok }
    val byokAccounts = filteredAccounts.filter { !it.isGrok && it.provider !in setOf("anthropic", "codex") }

    val hasAnyGrok = allAccounts.any { it.isGrok }
    val hasAnyByok = allAccounts.any { it.isByokOrCustom }
    val hasAnyRestricted = allAccounts.any { it.restrictedAccess }

    PullToRefreshBox(
        isRefreshing = state.isRefreshing,
        onRefresh = onRefresh,
        modifier = Modifier.fillMaxSize(),
    ) {
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!state.connectionError.isNullOrBlank()) {
                item {
                    Card(
                        colors = CardDefaults.cardColors(containerColor = Color(0xFF3B1214)),
                        border = BorderStroke(1.dp, AgentLbColors.ErrorRed),
                    ) {
                        Text(
                            text = state.connectionError,
                            color = AgentLbColors.ErrorRed,
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.padding(12.dp),
                        )
                    }
                }
            }

            item {
                FleetSummaryCard(
                    state = state,
                    isAdmin = isAdmin,
                    onTestFleet = onTestFleet,
                    onAddApiKey = { showAddApiKeyDialog = true },
                    onOpenClientGroups = onOpenClientGroups,
                )
            }

            item {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = query,
                        onValueChange = { query = it },
                        placeholder = { Text("Szukaj konta, modelu, dostawcy…") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        FleetProviderFilter.entries.forEach { pf ->
                            val visible = when (pf) {
                                FleetProviderFilter.GROK -> hasAnyGrok || providerFilter == FleetProviderFilter.GROK
                                FleetProviderFilter.BYOK -> hasAnyByok || providerFilter == FleetProviderFilter.BYOK
                                else -> true
                            }
                            if (visible) {
                                FilterChip(
                                    selected = providerFilter == pf,
                                    onClick = { providerFilterName = pf.name },
                                    label = { Text(pf.label) },
                                )
                            }
                        }
                        FilterChip(
                            selected = onlyProblems,
                            onClick = { onlyProblems = !onlyProblems },
                            label = { Text("Błędy") },
                        )
                        if (hasAnyRestricted || onlyRestricted) {
                            FilterChip(
                                selected = onlyRestricted,
                                onClick = { onlyRestricted = !onlyRestricted },
                                label = { Text("Ograniczone") },
                            )
                        }
                    }
                }
            }

            if (providerFilter == FleetProviderFilter.ALL || providerFilter == FleetProviderFilter.CLAUDE || claudeAccounts.isNotEmpty()) {
                item {
                    SectionHeader("CLAUDE (ANTHROPIC)", claudeAccounts.size, AgentLbColors.PurpleClaude)
                }
                if (claudeAccounts.isEmpty()) {
                    item {
                        Text(
                            text = if (onlyProblems || onlyRestricted || query.isNotBlank()) "Brak pasujących kont Claude." else "Brak skonfigurowanych kont Claude.",
                            style = MaterialTheme.typography.bodySmall,
                            color = AgentLbColors.TextMuted,
                        )
                    }
                } else {
                    items(claudeAccounts, key = { "claude:${it.stableId}" }) { account ->
                        PoolAccountCard(
                            account = account,
                            isActive = status?.currentByProvider?.anthropic == account.name,
                            isBusy = "pool:${account.stableId}" in state.busyKeys || "test:${account.stableId}" in state.busyKeys,
                            isAdmin = isAdmin,
                            onTest = { onTestAccount(account) },
                            onProbe = { onProbeAccount(account) },
                            onToggle = { onToggleAccount(account) },
                            onPromote = { onPromoteAccount(account) },
                            onResetCb = { onResetCb(account) },
                            onRelogin = { onStartRelogin(account) },
                            onEditApiKey = { editApiKeyAccount = account },
                            onManageAccess = { accessDialogAccount = account },
                            onOpenInspector = { onOpenInspector(account.id.orEmpty(), account.name, account.provider) },
                        )
                    }
                }
            }

            if (providerFilter == FleetProviderFilter.ALL || providerFilter == FleetProviderFilter.CODEX || codexAccounts.isNotEmpty()) {
                item {
                    Spacer(Modifier.height(4.dp))
                    SectionHeader("OPENAI CODEX", codexAccounts.size, AgentLbColors.HealthyGreen)
                }
                if (codexAccounts.isEmpty()) {
                    item {
                        Text(
                            text = if (onlyProblems || onlyRestricted || query.isNotBlank()) "Brak pasujących kont Codex." else "Brak skonfigurowanych kont Codex.",
                            style = MaterialTheme.typography.bodySmall,
                            color = AgentLbColors.TextMuted,
                        )
                    }
                } else {
                    items(codexAccounts, key = { "codex:${it.stableId}" }) { account ->
                        PoolAccountCard(
                            account = account,
                            isActive = status?.currentByProvider?.codex == account.name,
                            isBusy = "pool:${account.stableId}" in state.busyKeys || "test:${account.stableId}" in state.busyKeys,
                            isAdmin = isAdmin,
                            onTest = { onTestAccount(account) },
                            onProbe = { onProbeAccount(account) },
                            onToggle = { onToggleAccount(account) },
                            onPromote = { onPromoteAccount(account) },
                            onResetCb = { onResetCb(account) },
                            onRelogin = { onStartRelogin(account) },
                            onEditApiKey = { editApiKeyAccount = account },
                            onManageAccess = { accessDialogAccount = account },
                            onOpenInspector = { onOpenInspector(account.id.orEmpty(), account.name, account.provider) },
                        )
                    }
                }
            }

            if (grokAccounts.isNotEmpty()) {
                item {
                    Spacer(Modifier.height(4.dp))
                    SectionHeader("GROK (XAI)", grokAccounts.size, AgentLbColors.AccentBlue)
                }
                items(grokAccounts, key = { "grok:${it.stableId}" }) { account ->
                    PoolAccountCard(
                        account = account,
                        isActive = status?.currentByProvider?.grok == account.name || status?.currentByProvider?.codex == account.name,
                        isBusy = "pool:${account.stableId}" in state.busyKeys || "test:${account.stableId}" in state.busyKeys,
                        isAdmin = isAdmin,
                        onTest = { onTestAccount(account) },
                        onProbe = { onProbeAccount(account) },
                        onToggle = { onToggleAccount(account) },
                        onPromote = { onPromoteAccount(account) },
                        onResetCb = { onResetCb(account) },
                        onRelogin = { onStartRelogin(account) },
                        onEditApiKey = { editApiKeyAccount = account },
                        onManageAccess = { accessDialogAccount = account },
                        onOpenInspector = { onOpenInspector(account.id.orEmpty(), account.name, account.provider) },
                    )
                }
            }

            if (byokAccounts.isNotEmpty()) {
                item {
                    Spacer(Modifier.height(4.dp))
                    SectionHeader("BYOK / INNE", byokAccounts.size, AgentLbColors.WarningAmber)
                }
                items(byokAccounts, key = { "byok:${it.stableId}" }) { account ->
                    PoolAccountCard(
                        account = account,
                        isActive = status?.currentByProvider?.byok == account.name,
                        isBusy = "pool:${account.stableId}" in state.busyKeys || "test:${account.stableId}" in state.busyKeys,
                        isAdmin = isAdmin,
                        onTest = { onTestAccount(account) },
                        onProbe = { onProbeAccount(account) },
                        onToggle = { onToggleAccount(account) },
                        onPromote = { onPromoteAccount(account) },
                        onResetCb = { onResetCb(account) },
                        onRelogin = { onStartRelogin(account) },
                        onEditApiKey = { editApiKeyAccount = account },
                        onManageAccess = { accessDialogAccount = account },
                        onOpenInspector = { onOpenInspector(account.id.orEmpty(), account.name, account.provider) },
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FleetSummaryCard(
    state: AgentLbUiState,
    isAdmin: Boolean,
    onTestFleet: () -> Unit,
    onAddApiKey: () -> Unit,
    onOpenClientGroups: () -> Unit,
) {
    val status = state.status
    val fleetBusy = "fleet:health" in state.busyKeys
    Card(
        colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
        border = BorderStroke(1.dp, AgentLbColors.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "Aktywne konta",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = "Sesje: ${status?.sessions?.active ?: 0} aktywnych · Alerty: ${state.alerts.size}",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
                Button(
                    onClick = onTestFleet,
                    enabled = !fleetBusy,
                ) {
                    if (fleetBusy) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    } else {
                        Text("Testuj flotę")
                    }
                }
            }

            Text(
                text = "Claude: ${status?.currentByProvider?.anthropic ?: "brak dostępnego"}",
                style = MaterialTheme.typography.bodySmall,
                color = if (status?.currentByProvider?.anthropic != null) AgentLbColors.HealthyGreen else AgentLbColors.ErrorRed,
            )
            Text(
                text = "Codex: ${status?.currentByProvider?.codex ?: "brak dostępnego"}",
                style = MaterialTheme.typography.bodySmall,
                color = if (status?.currentByProvider?.codex != null) AgentLbColors.HealthyGreen else AgentLbColors.ErrorRed,
            )
            if (status?.accounts?.any { it.isGrok } == true) {
                val grokActive = status.currentByProvider?.grok
                    ?: status.accounts.firstOrNull { it.isGrok && !it.disabled && it.unavailable == null }?.name
                Text(
                    text = "Grok: ${grokActive ?: "brak dostępnego"}",
                    style = MaterialTheme.typography.bodySmall,
                    color = if (grokActive != null) AgentLbColors.HealthyGreen else AgentLbColors.WarningAmber,
                )
            }
            val museAccounts = if (state.muse?.enabled == true) state.muse.accounts else emptyList()
            if (museAccounts.isNotEmpty()) {
                val museEnabled = museAccounts.filter { it.enabled }
                val museHealthy = museEnabled.count { it.state == "healthy" && it.hasAnyAuth && !it.awaitingApproval }
                Text(
                    text = "Muse: $museHealthy/${museEnabled.size} sprawnych",
                    style = MaterialTheme.typography.bodySmall,
                    color = if (museHealthy > 0) AgentLbColors.HealthyGreen else AgentLbColors.WarningAmber,
                )
            }
            FleetCapacityBlock(state.fleetCapacity)
            state.promptCacheLine?.let { line ->
                Text(
                    text = line,
                    color = AgentLbColors.TextMuted,
                    fontSize = 14.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (status?.draining == true) {
                StatusPill("TRYB OPRÓŻNIANIA (DRAIN)", AgentLbColors.WarningAmber)
            }
            if (isAdmin) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    OutlinedButton(onClick = onAddApiKey) {
                        Text("+ Klucz API / BYOK")
                    }
                    OutlinedButton(onClick = onOpenClientGroups) {
                        Text("Grupy klientów")
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FleetCapacityBlock(capacity: FleetCapacity?) {
    if (capacity == null || capacity.enabledAccounts <= 0) return
    Text(
        text = "Pojemność floty",
        fontSize = 16.sp,
        fontWeight = FontWeight.SemiBold,
        color = AgentLbColors.TextPrimary,
    )
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        CapacityPill(capacityPillText("5h", capacity.remaining5hPct), capacitySeverity(capacity.remaining5hPct))
        CapacityPill(capacityPillText("24h", capacity.remaining24hPct), capacitySeverity(capacity.remaining24hPct))
        capacity.tiers.forEach { tier ->
            CapacityPill(tierPillText(tier), capacitySeverity(tier.remaining5hPct))
        }
    }
}

@Composable
private fun CapacityPill(text: String, severity: CapacitySeverity) {
    val color = when (severity) {
        CapacitySeverity.OK -> AgentLbColors.HealthyGreen
        CapacitySeverity.WARN -> AgentLbColors.WarningAmber
        CapacitySeverity.BAD -> AgentLbColors.ErrorRed
    }
    val borderAlpha = if (severity == CapacitySeverity.BAD) 0.45f else 0.40f
    Surface(
        color = color.copy(alpha = 0.12f),
        border = BorderStroke(1.dp, color.copy(alpha = borderAlpha)),
        shape = RoundedCornerShape(4.dp),
    ) {
        Text(
            text = text,
            color = color,
            fontSize = 12.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PoolAccountCard(
    account: PoolAccount,
    isActive: Boolean,
    isBusy: Boolean,
    isAdmin: Boolean,
    onTest: () -> Unit,
    onProbe: () -> Unit,
    onToggle: () -> Unit,
    onPromote: () -> Unit,
    onResetCb: () -> Unit,
    onRelogin: () -> Unit,
    onEditApiKey: () -> Unit,
    onManageAccess: () -> Unit,
    onOpenInspector: () -> Unit,
) {
    var moreExpanded by rememberSaveable(account.stableId) { mutableStateOf(false) }
    val hasError = !account.disabled && (account.unavailable != null || account.status == "error" || account.status == "auth" || account.deadRefreshToken)
    val needsOAuthRelogin = account.type == "oauth" && (account.deadRefreshToken || account.needsRelogin || account.status == "error" || account.status == "auth" || account.unavailable == "error")
    val borderColor = when {
        account.disabled -> AgentLbColors.Border
        hasError -> AgentLbColors.ErrorRed
        isActive -> AgentLbColors.HealthyGreen
        else -> AgentLbColors.Border
    }

    Card(
        colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
        border = BorderStroke(1.dp, borderColor),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = account.name,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.Bold,
                    )
                    Text(
                        text = "Priorytet ${account.priority} · ${account.displayPlan} · ${account.usage?.totalRequests ?: 0} zap.",
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
                if (isBusy) {
                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                } else {
                    StatusPill(
                        text = when {
                            account.disabled -> "Wyłączone"
                            hasError -> account.unavailable ?: "Błąd"
                            isActive -> "AKTYWNE"
                            else -> "SPRAWNE"
                        },
                        color = when {
                            account.disabled -> AgentLbColors.TextMuted
                            hasError -> AgentLbColors.ErrorRed
                            else -> AgentLbColors.HealthyGreen
                        },
                    )
                }
            }

            // Upstream, BYOK/Local & Restricted Access badges
            val upstreamLabel = account.effectiveUpstreamLabel
            if (upstreamLabel != null || account.isByokOrCustom || account.restrictedAccess) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (upstreamLabel != null) {
                        StatusPill(upstreamLabel, AgentLbColors.AccentBlue)
                    }
                    if (account.isByokOrCustom) {
                        val isLocal = account.isLocalEndpoint
                        val existingText = (upstreamLabel ?: account.displayPlan).lowercase()
                        val alreadyTagged = if (isLocal) "local" in existingText else "byok" in existingText
                        if (!alreadyTagged) {
                            StatusPill(
                                text = if (isLocal) "Lokalne" else "BYOK",
                                color = if (isLocal) AgentLbColors.HealthyGreen else AgentLbColors.WarningAmber,
                            )
                        }
                    }
                    if (account.restrictedAccess) {
                        StatusPill("Ograniczony dostęp", AgentLbColors.PurpleClaude)
                    }
                }
            }

            if (!account.defaultModel.isNullOrBlank()) {
                val mappedAll = account.modelMap?.containsKey("*") == true
                Text(
                    text = "Model: ${account.defaultModel}${if (mappedAll) " (wszystkie *)" else ""}",
                    style = MaterialTheme.typography.labelSmall,
                    color = AgentLbColors.TextMuted,
                )
            }

            account.quota?.unified5h?.let { q5h ->
                QuotaBarRow("Okno 5h", q5h.toFloat())
            }
            account.quota?.unified7d?.let { q7d ->
                QuotaBarRow("Tydzień 7d", q7d.toFloat())
            }
            account.quota?.backend?.let { backend ->
                val bLabel = when (backend.label) {
                    "Balance" -> "Saldo"
                    null, "" -> "Limit"
                    else -> backend.label
                }
                val util = backend.utilization
                if (util != null && util.isFinite()) {
                    val rowLabel = if (!backend.text.isNullOrBlank()) "$bLabel · ${backend.text}" else bLabel
                    QuotaBarRow(rowLabel, util.toFloat())
                } else if (!backend.text.isNullOrBlank()) {
                    Text(
                        text = "$bLabel: ${backend.text}",
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.AccentBlue,
                    )
                }
            }

            val forecast = account.quotaForecast
            if (forecast != null && forecast.atRisk) {
                val etaMs = forecast.soonestEtaMs
                val etaText = if (etaMs != null && etaMs > 0L) {
                    "Prognoza limitu: wyczerpanie za ~${formatEtaDuration(etaMs)}"
                } else {
                    "Prognoza limitu: konto na granicy wyczerpania"
                }
                val isCritical = forecast.window5h?.status in CRITICAL_FORECAST_STATUSES ||
                    forecast.window7d?.status in CRITICAL_FORECAST_STATUSES
                Text(
                    text = etaText,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (isCritical) AgentLbColors.ErrorRed else AgentLbColors.WarningAmber,
                    fontWeight = FontWeight.SemiBold,
                )
            }

            val errText = account.lastError?.error ?: account.lastTest?.takeIf { !it.ok }?.error
            if (account.deadRefreshToken) {
                Text(
                    text = "Token odświeżania odrzucony (invalid_grant) — wymagane ponowne logowanie OAuth.",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.ErrorRed,
                    fontWeight = FontWeight.SemiBold,
                )
            } else if (!errText.isNullOrBlank() && hasError) {
                Text(
                    text = errText,
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.ErrorRed,
                )
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (needsOAuthRelogin) {
                    Button(onClick = onRelogin, enabled = !isBusy) {
                        Text("Zaloguj ponownie")
                    }
                }
                OutlinedButton(onClick = onTest, enabled = !isBusy) {
                    Text("Test")
                }
                AssistChip(onClick = onProbe, enabled = !isBusy, label = { Text("Limity") })
                if (isAdmin && !account.id.isNullOrBlank()) {
                    AssistChip(onClick = onManageAccess, enabled = !isBusy, label = { Text("Dostęp") })
                }
                if (isAdmin && account.isApiKey) {
                    AssistChip(onClick = onEditApiKey, enabled = !isBusy, label = { Text("Edytuj") })
                }
                AssistChip(
                    onClick = { moreExpanded = !moreExpanded },
                    label = { Text(if (moreExpanded) "Mniej ▴" else "Więcej ▾") },
                )
            }

            if (moreExpanded) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    AssistChip(onClick = onOpenInspector, label = { Text("Inspektor") })
                    AssistChip(
                        onClick = onToggle,
                        enabled = !isBusy,
                        label = { Text(if (account.disabled) "Włącz" else "Wyłącz") },
                    )
                    if (account.priority > 0) {
                        AssistChip(onClick = onPromote, enabled = !isBusy, label = { Text("Na górę") })
                    }
                    if (account.circuitBreaker?.state?.equals("open", ignoreCase = true) == true || account.unavailable == "circuit-breaker") {
                        AssistChip(onClick = onResetCb, enabled = !isBusy, label = { Text("Reset CB") })
                    }
                }
            }

            AccountAttribution(
                byClient = account.usage?.byClient.orEmpty(),
                byModel = account.usage?.byModel.orEmpty(),
                burnRate = account.burnRate,
            )
        }
    }
}

@Composable
fun SectionHeader(title: String, count: Int, accent: Color) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.labelLarge,
            color = accent,
            fontWeight = FontWeight.Bold,
        )
        Text(
            text = "($count)",
            style = MaterialTheme.typography.labelMedium,
            color = AgentLbColors.TextMuted,
        )
    }
}

@Composable
fun StatusPill(text: String, color: Color) {
    Surface(
        color = color.copy(alpha = 0.16f),
        border = BorderStroke(1.dp, color.copy(alpha = 0.55f)),
        shape = MaterialTheme.shapes.small,
    ) {
        Text(
            text = text,
            color = color,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
        )
    }
}

@Composable
fun QuotaBarRow(label: String, usedFraction: Float) {
    val clamped = usedFraction.coerceIn(0f, 1f)
    val pct = (clamped * 100f).roundToInt()
    val barColor = when {
        clamped >= 0.90f -> AgentLbColors.ErrorRed
        clamped >= 0.70f -> AgentLbColors.WarningAmber
        else -> AgentLbColors.HealthyGreen
    }
    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = AgentLbColors.TextMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text("$pct%", style = MaterialTheme.typography.labelSmall, color = barColor)
        }
        LinearProgressIndicator(
            progress = { clamped },
            color = barColor,
            trackColor = AgentLbColors.SurfaceVariant,
            modifier = Modifier
                .fillMaxWidth()
                .height(6.dp),
        )
    }
}

private fun formatEtaDuration(ms: Long): String {
    val totalMin = (ms / 60_000L).coerceAtLeast(1L)
    val hours = totalMin / 60L
    val mins = totalMin % 60L
    return when {
        hours >= 24L -> "${hours / 24L}d ${hours % 24L}h"
        hours > 0L && mins > 0L -> "${hours}h ${mins}m"
        hours > 0L -> "${hours}h"
        else -> "${mins}m"
    }
}
