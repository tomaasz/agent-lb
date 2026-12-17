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
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.MuseAccount
import com.agentlb.android.core.MuseAccountsResponse
import com.agentlb.android.ui.theme.AgentLbColors
import java.text.SimpleDateFormat
import java.time.Instant
import java.util.Date
import java.util.Locale

private enum class MusePromptMode {
    AUTO,
    BROADCAST,
    SINGLE,
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun MuseScreen(
    state: AgentLbUiState,
    onRefresh: () -> Unit,
    onCheckAll: () -> Unit,
    onAddAccount: (name: String, email: String?, vpnRegion: String?, exchangeDir: String?, autoApproveDriveTools: Boolean) -> Unit,
    onCheckAccount: (MuseAccount) -> Unit,
    onSendPrompt: (accountName: String?, prompt: String) -> Unit,
    onBroadcastPrompt: (prompt: String) -> Unit,
    onStartLogin: (MuseAccount) -> Unit,
    onCompleteLogin: () -> Unit,
    onCancelLogin: () -> Unit,
    onToggleEnabled: (MuseAccount) -> Unit,
    onToggleAutoApprove: (MuseAccount) -> Unit,
    onUpdateEmail: (MuseAccount, String) -> Unit,
    onSetTokenLimit: (MuseAccount, report: Boolean) -> Unit,
    onDeleteAccount: (MuseAccount) -> Unit,
) {
    val context = LocalContext.current
    var query by rememberSaveable { mutableStateOf("") }
    var onlyProblems by rememberSaveable { mutableStateOf(false) }

    var showAddDialog by rememberSaveable { mutableStateOf(false) }
    var promptMode by remember { mutableStateOf<MusePromptMode?>(null) }
    var promptTargetAccount by remember { mutableStateOf<MuseAccount?>(null) }
    var editEmailAccount by remember { mutableStateOf<MuseAccount?>(null) }
    var deleteConfirmAccount by remember { mutableStateOf<MuseAccount?>(null) }

    val muse = state.muse
    val allAccounts = muse?.accounts.orEmpty()
    val filteredAccounts = allAccounts.filter { acc ->
        val matchesQuery = query.isBlank() ||
            acc.name.contains(query, ignoreCase = true) ||
            (acc.email?.contains(query, ignoreCase = true) == true) ||
            (acc.exchangeDir?.contains(query, ignoreCase = true) == true)
        matchesQuery && (!onlyProblems || acc.hasProblem)
    }

    // Active guided noVNC login modal
    state.museLoginSession?.let { session ->
        val egressLabel = buildString {
            append(session.regionId ?: "direct")
            if (!session.egressCountry.isNullOrBlank()) append(" · ${session.egressCountry}")
            if (!session.egressIp.isNullOrBlank()) append(" (${session.egressIp})")
        }
        AlertDialog(
            onDismissRequest = { if (!state.isMuseLoginBusy) onCancelLogin() },
            title = { Text("Logowanie Muse: ${session.accountName}") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text = "Wyjście: $egressLabel",
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.AccentBlue,
                    )
                    Text(
                        text = "1. Otwórz jednorazowe okno noVNC (po Tailscale) i zaloguj się na konto Meta Muse oraz podłącz Google Drive.\n2. Po zalogowaniu wróć tutaj i stuknij „Zapisz sesję”.",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                    OutlinedButton(
                        onClick = {
                            if (AgentLbApiClient.isSafeTailscaleNoVncUrl(session.novncUrl)) {
                                runCatching {
                                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(session.novncUrl)))
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Otwórz noVNC (Tailscale)")
                    }
                }
            },
            confirmButton = {
                TextButton(
                    onClick = onCompleteLogin,
                    enabled = !state.isMuseLoginBusy,
                ) {
                    Text(if (state.isMuseLoginBusy) "Zapisywanie…" else "Zapisz sesję")
                }
            },
            dismissButton = {
                TextButton(onClick = onCancelLogin, enabled = !state.isMuseLoginBusy) {
                    Text("Anuluj")
                }
            },
        )
    }

    // Add account dialog
    if (showAddDialog) {
        val regionOptions = remember(muse) {
            val keys = muse?.regions?.keys?.toList().orEmpty()
            if (keys.isNotEmpty()) keys else listOf(muse?.defaultRegion ?: "direct")
        }
        val nextNum = remember(allAccounts) {
            val maxExisting = allAccounts.mapNotNull {
                Regex("^muse-(\\d+)$").matchEntire(it.name)?.groupValues?.getOrNull(1)?.toIntOrNull()
            }.maxOrNull() ?: 0
            maxExisting + 1
        }
        var nameInput by remember { mutableStateOf("muse-$nextNum") }
        var emailInput by remember { mutableStateOf("") }
        var exchangeInput by remember { mutableStateOf("") }
        var selectedRegion by remember {
            mutableStateOf(muse?.defaultRegion?.takeIf { it in regionOptions } ?: regionOptions.first())
        }
        var autoApprove by remember { mutableStateOf(true) }

        AlertDialog(
            onDismissRequest = { showAddDialog = false },
            title = { Text("Dodaj konto Muse") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = nameInput,
                        onValueChange = { nameInput = it },
                        label = { Text("Nazwa (np. muse-$nextNum)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = emailInput,
                        onValueChange = { emailInput = it },
                        label = { Text("E-mail konta (opcjonalnie)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = exchangeInput,
                        onValueChange = { exchangeInput = it },
                        label = { Text("Folder Drive (puste = automatyczny)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    SelectionMenu(
                        label = "Wyjście / region",
                        selected = selectedRegion,
                        options = regionOptions,
                        optionLabel = { it },
                        onSelect = { selectedRegion = it },
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "Auto-zatwierdzanie Google Drive",
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.weight(1f),
                        )
                        Switch(checked = autoApprove, onCheckedChange = { autoApprove = it })
                    }
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        onAddAccount(
                            nameInput,
                            emailInput.takeIf { it.isNotBlank() },
                            selectedRegion,
                            exchangeInput.takeIf { it.isNotBlank() },
                            autoApprove,
                        )
                        showAddDialog = false
                    },
                    enabled = nameInput.isNotBlank(),
                ) {
                    Text("Dodaj")
                }
            },
            dismissButton = {
                TextButton(onClick = { showAddDialog = false }) {
                    Text("Anuluj")
                }
            },
        )
    }

    // Send prompt dialog (single / auto / broadcast)
    val activePromptMode = promptMode
    if (activePromptMode != null) {
        val defaultText = when (activePromptMode) {
            MusePromptMode.SINGLE -> {
                val dir = promptTargetAccount?.exchangeDir ?: "_akta_trans_exchange"
                "Sprawdź folder $dir/inbox w Google Drive i przetwórz nowe paczki."
            }
            MusePromptMode.AUTO -> "Sprawdź inbox/ w swoim folderze wymiany i przetwórz oczekujące paczki."
            MusePromptMode.BROADCAST -> "Sprawdź inbox/ w swoim folderze wymiany i przetwórz nowe paczki."
        }
        var promptInput by remember(activePromptMode, promptTargetAccount?.name) { mutableStateOf(defaultText) }
        val title = when (activePromptMode) {
            MusePromptMode.SINGLE -> "Wyślij prompt: ${promptTargetAccount?.name.orEmpty()}"
            MusePromptMode.AUTO -> "Wyślij prompt (automatyczny wybór)"
            MusePromptMode.BROADCAST -> "Broadcast do wszystkich aktywnych Muse"
        }
        AlertDialog(
            onDismissRequest = {
                promptMode = null
                promptTargetAccount = null
            },
            title = { Text(title) },
            text = {
                OutlinedTextField(
                    value = promptInput,
                    onValueChange = { promptInput = it },
                    label = { Text("Treść wiadomości") },
                    minLines = 3,
                    maxLines = 6,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        when (activePromptMode) {
                            MusePromptMode.SINGLE -> onSendPrompt(promptTargetAccount?.name, promptInput)
                            MusePromptMode.AUTO -> onSendPrompt(null, promptInput)
                            MusePromptMode.BROADCAST -> onBroadcastPrompt(promptInput)
                        }
                        promptMode = null
                        promptTargetAccount = null
                    },
                    enabled = promptInput.isNotBlank(),
                ) {
                    Text(if (activePromptMode == MusePromptMode.BROADCAST) "Roześlij" else "Wyślij")
                }
            },
            dismissButton = {
                TextButton(onClick = {
                    promptMode = null
                    promptTargetAccount = null
                }) {
                    Text("Anuluj")
                }
            },
        )
    }

    // Edit email dialog
    editEmailAccount?.let { acc ->
        var emailDraft by remember(acc.name) { mutableStateOf(acc.email.orEmpty()) }
        AlertDialog(
            onDismissRequest = { editEmailAccount = null },
            title = { Text("E-mail konta: ${acc.name}") },
            text = {
                OutlinedTextField(
                    value = emailDraft,
                    onValueChange = { emailDraft = it },
                    label = { Text("Adres e-mail (puste = wyczyść)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    onUpdateEmail(acc, emailDraft)
                    editEmailAccount = null
                }) {
                    Text("Zapisz")
                }
            },
            dismissButton = {
                TextButton(onClick = { editEmailAccount = null }) {
                    Text("Anuluj")
                }
            },
        )
    }

    // Delete account confirmation dialog
    deleteConfirmAccount?.let { acc ->
        AlertDialog(
            onDismissRequest = { deleteConfirmAccount = null },
            title = { Text("Usunąć konto ${acc.name}?") },
            text = {
                Text(
                    text = "Konto ${acc.name} oraz zapisana zaszyfrowana sesja zostaną trwale usunięte z Agent LB.",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.TextMuted,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    onDeleteAccount(acc)
                    deleteConfirmAccount = null
                }) {
                    Text("Usuń", color = AgentLbColors.ErrorRed)
                }
            },
            dismissButton = {
                TextButton(onClick = { deleteConfirmAccount = null }) {
                    Text("Anuluj")
                }
            },
        )
    }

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
            item {
                MuseSummaryCard(
                    muse = muse,
                    busyKeys = state.busyKeys,
                    onCheckAll = onCheckAll,
                    onOpenAutoSend = {
                        promptTargetAccount = null
                        promptMode = MusePromptMode.AUTO
                    },
                    onOpenBroadcast = {
                        promptTargetAccount = null
                        promptMode = MusePromptMode.BROADCAST
                    },
                    onOpenAdd = { showAddDialog = true },
                )
            }

            item {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    OutlinedTextField(
                        value = query,
                        onValueChange = { query = it },
                        placeholder = { Text("Szukaj konta Muse…") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    FilterChip(
                        selected = onlyProblems,
                        onClick = { onlyProblems = !onlyProblems },
                        label = { Text("Problemy") },
                    )
                }
            }

            if (muse == null) {
                item {
                    Text(
                        text = "Serwer nie zwrócił danych dostawcy Muse (wymaga Agent LB z Fazą 34).",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
            } else if (filteredAccounts.isEmpty()) {
                item {
                    Text(
                        text = if (onlyProblems || query.isNotBlank()) {
                            "Brak pasujących kont Muse."
                        } else {
                            "Brak skonfigurowanych kont Muse. Stuknij „Dodaj konto”, aby rozpocząć."
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
            } else {
                items(filteredAccounts, key = { "muse:${it.name}" }) { account ->
                    val isBusy = "muse:${account.name}" in state.busyKeys ||
                        "muse:send:${account.name}" in state.busyKeys ||
                        (state.isMuseLoginBusy && state.museLoginSession?.accountName == account.name)
                    MuseAccountCard(
                        account = account,
                        isBusy = isBusy,
                        isLoginBusy = state.isMuseLoginBusy,
                        onCheck = { onCheckAccount(account) },
                        onSend = {
                            promptTargetAccount = account
                            promptMode = MusePromptMode.SINGLE
                        },
                        onStartLogin = { onStartLogin(account) },
                        onToggleEnabled = { onToggleEnabled(account) },
                        onToggleAutoApprove = { onToggleAutoApprove(account) },
                        onEditEmail = { editEmailAccount = account },
                        onSetTokenLimit = { report -> onSetTokenLimit(account, report) },
                        onDelete = { deleteConfirmAccount = account },
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MuseSummaryCard(
    muse: MuseAccountsResponse?,
    busyKeys: Set<String>,
    onCheckAll: () -> Unit,
    onOpenAutoSend: () -> Unit,
    onOpenBroadcast: () -> Unit,
    onOpenAdd: () -> Unit,
) {
    val summary = muse?.summary
    val checkAllBusy = "muse:check-all" in busyKeys
    val sendBusy = "muse:send:auto" in busyKeys || "muse:broadcast" in busyKeys
    Card(
        colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
        border = BorderStroke(1.dp, AgentLbColors.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "Flota Meta Muse",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = if (muse?.enabled == false) {
                            "Muse wyłączone w konfiguracji serwera"
                        } else {
                            val total = summary?.total ?: muse?.accounts?.size ?: 0
                            val healthy = summary?.healthy ?: 0
                            val limited = summary?.tokenLimited ?: 0
                            val approvals = summary?.awaitingApproval ?: 0
                            "Sprawne: $healthy/$total · Limity: $limited · Zatwierdzenia: $approvals"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
                StatusPill(
                    text = muse?.defaultRegion ?: "direct",
                    color = AgentLbColors.AccentBlue,
                )
            }

            val regions = muse?.regions.orEmpty()
            if (regions.isNotEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    regions.forEach { (id, reg) ->
                        val label = buildString {
                            append(id)
                            if (reg.mode == "direct") {
                                append(": Direct OK")
                            } else if (reg.ok) {
                                append(": ${reg.country ?: "OK"}")
                            } else {
                                append(": NIEDOSTĘPNY")
                            }
                        }
                        val color = if (reg.ok) AgentLbColors.HealthyGreen else AgentLbColors.ErrorRed
                        StatusPill(label, color)
                    }
                }
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Button(onClick = onCheckAll, enabled = !checkAllBusy && muse?.enabled == true) {
                    if (checkAllBusy) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    } else {
                        Text("Sprawdź wszystkie")
                    }
                }
                OutlinedButton(onClick = onOpenAdd, enabled = muse != null) {
                    Text("+ Dodaj konto")
                }
                OutlinedButton(onClick = onOpenAutoSend, enabled = !sendBusy && muse?.enabled == true) {
                    Text("Wyślij (auto)")
                }
                OutlinedButton(onClick = onOpenBroadcast, enabled = !sendBusy && muse?.enabled == true) {
                    Text("Broadcast")
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MuseAccountCard(
    account: MuseAccount,
    isBusy: Boolean,
    isLoginBusy: Boolean,
    onCheck: () -> Unit,
    onSend: () -> Unit,
    onStartLogin: () -> Unit,
    onToggleEnabled: () -> Unit,
    onToggleAutoApprove: () -> Unit,
    onEditEmail: () -> Unit,
    onSetTokenLimit: (report: Boolean) -> Unit,
    onDelete: () -> Unit,
) {
    val (stateLabel, stateColor) = museStateBadge(account)
    val borderColor = when {
        !account.enabled -> AgentLbColors.Border
        account.state == "healthy" && account.hasSession && !account.awaitingApproval -> AgentLbColors.HealthyGreen.copy(alpha = 0.6f)
        account.state == "token_limited" || account.state == "awaiting_approval" || account.awaitingApproval -> AgentLbColors.WarningAmber
        else -> AgentLbColors.ErrorRed
    }

    Card(
        colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
        border = BorderStroke(1.dp, borderColor),
        modifier = Modifier
            .fillMaxWidth()
            .alpha(if (account.enabled) 1f else 0.65f),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = account.name,
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = AgentLbColors.TextPrimary,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StatusPill(stateLabel, stateColor)
                    StatusPill(account.vpnRegion, AgentLbColors.TextMuted)
                }
            }

            if (!account.email.isNullOrBlank()) {
                Text(
                    text = "Konto: ${account.email}",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.TextPrimary,
                    fontWeight = FontWeight.Medium,
                )
            }

            val metaParts = buildList {
                if (!account.exchangeDir.isNullOrBlank()) add("Drive: ${account.exchangeDir}")
                add("Wysłane: ${account.sendCount}")
                if (account.autoApprovalCount > 0) add("Auto-GD: ${account.autoApprovalCount}×")
            }
            Text(
                text = metaParts.joinToString(" · "),
                style = MaterialTheme.typography.bodySmall,
                color = AgentLbColors.TextMuted,
            )

            // Google Drive & auto-approve status row
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                val (gdText, gdColor) = when (account.googleDriveConnected) {
                    true -> "Google Drive: połączony" to AgentLbColors.HealthyGreen
                    false -> "Google Drive: brak połączenia" to AgentLbColors.ErrorRed
                    null -> "Google Drive: niesprawdzony" to AgentLbColors.TextMuted
                }
                StatusPill(gdText, gdColor)
                StatusPill(
                    text = if (account.autoApproveDriveTools) "Auto-GD: WŁ" else "Auto-GD: WYŁ",
                    color = if (account.autoApproveDriveTools) AgentLbColors.AccentBlue else AgentLbColors.TextMuted,
                )
            }

            // Live usage & limits
            account.usage?.let { usage ->
                val pct = usage.weeklyUsedPct
                if (pct != null) {
                    val label = buildString {
                        append(usage.plan?.takeIf { it.isNotBlank() } ?: "Limit tygodniowy")
                        if (!usage.weeklyResetsText.isNullOrBlank()) append(" · reset ${usage.weeklyResetsText}")
                    }
                    QuotaBarRow(label = label, usedFraction = pct / 100f)
                }
                val extraParts = buildList {
                    if (usage.additionalUsedPct != null) add("Dodatkowe: ${usage.additionalUsedPct}%")
                    if (!usage.additionalRemainingText.isNullOrBlank()) add(usage.additionalRemainingText)
                }
                if (extraParts.isNotEmpty()) {
                    Text(
                        text = extraParts.joinToString(" · "),
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
            }

            // Last reply timestamp + excerpt
            val replyTimeText = formatMuseRelativeTime(account.lastReplyAt)
            if (replyTimeText != null) {
                Text(
                    text = "Ostatnia odpowiedź: $replyTimeText",
                    style = MaterialTheme.typography.labelSmall,
                    color = AgentLbColors.AccentBlue,
                )
            }
            if (!account.lastReply.isNullOrBlank()) {
                Text(
                    text = account.lastReply,
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.TextMuted,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            // Pending approval banner
            if (account.awaitingApproval || account.state == "awaiting_approval") {
                Card(
                    colors = CardDefaults.cardColors(containerColor = Color(0xFF332609)),
                    border = BorderStroke(1.dp, AgentLbColors.WarningAmber),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = "Wymaga zatwierdzenia: ${account.approvalPrompt ?: "Otwórz noVNC, aby zatwierdzić akcję."}",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.WarningAmber,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(10.dp),
                    )
                }
            }

            // Token limit reason
            if (account.state == "token_limited" && !account.tokenLimitReason.isNullOrBlank()) {
                Text(
                    text = "Limit: ${account.tokenLimitReason}",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.WarningAmber,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            // Last error
            if (!account.lastError.isNullOrBlank()) {
                Text(
                    text = "Błąd: ${account.lastError}",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.ErrorRed,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            // Action chips
            if (isBusy) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    Text("Wykonywanie operacji…", style = MaterialTheme.typography.labelSmall, color = AgentLbColors.TextMuted)
                }
            } else {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    AssistChip(onClick = onCheck, label = { Text("Sprawdź") })
                    if (account.enabled && account.hasSession) {
                        AssistChip(onClick = onSend, label = { Text("Wyślij") })
                    }
                    AssistChip(
                        onClick = onStartLogin,
                        enabled = !isLoginBusy,
                        label = { Text(if (account.hasSession) "Odnów (noVNC)" else "Logowanie (noVNC)") },
                    )
                    AssistChip(
                        onClick = onToggleEnabled,
                        label = {
                            Text(
                                text = if (account.enabled) "Wyłącz" else "Włącz",
                                color = if (account.enabled) AgentLbColors.WarningAmber else AgentLbColors.HealthyGreen,
                            )
                        },
                    )
                    AssistChip(
                        onClick = onToggleAutoApprove,
                        label = { Text(if (account.autoApproveDriveTools) "Wył. Auto-GD" else "Wł. Auto-GD") },
                    )
                    AssistChip(onClick = onEditEmail, label = { Text("E-mail") })
                    AssistChip(
                        onClick = { onSetTokenLimit(account.state != "token_limited") },
                        label = { Text(if (account.state == "token_limited") "Wyczyść limit" else "Zgłoś limit") },
                    )
                    AssistChip(
                        onClick = onDelete,
                        label = { Text("Usuń", color = AgentLbColors.ErrorRed) },
                    )
                }
            }
        }
    }
}

internal fun museStateBadge(account: MuseAccount): Pair<String, Color> = when {
    !account.enabled || account.state == "disabled" -> "Wyłączone" to AgentLbColors.TextMuted
    account.state == "healthy" && account.hasSession -> "Zalogowane" to AgentLbColors.HealthyGreen
    account.state == "awaiting_approval" || account.awaitingApproval -> "Zatwierdzenie" to AgentLbColors.WarningAmber
    account.state == "token_limited" -> "Limit tokenów" to AgentLbColors.WarningAmber
    account.state == "vpn_unavailable" -> "Brak VPN" to AgentLbColors.ErrorRed
    account.state == "login_required" || !account.hasSession -> "Wymaga logowania" to AgentLbColors.ErrorRed
    else -> "Błąd" to AgentLbColors.ErrorRed
}

internal fun formatMuseRelativeTime(isoTimestamp: String?, nowMs: Long = System.currentTimeMillis()): String? {
    if (isoTimestamp.isNullOrBlank()) return null
    val epochMs = runCatching { Instant.parse(isoTimestamp).toEpochMilli() }.getOrNull() ?: return null
    val clock = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(epochMs))
    val diffSec = ((nowMs - epochMs) / 1000L).coerceAtLeast(0L)
    val rel = when {
        diffSec < 60L -> "przed chwilą"
        diffSec < 3600L -> "${diffSec / 60L} min temu"
        diffSec < 86_400L -> "${diffSec / 3600L} godz. temu"
        else -> "${diffSec / 86_400L} dni temu"
    }
    return "$clock ($rel)"
}
