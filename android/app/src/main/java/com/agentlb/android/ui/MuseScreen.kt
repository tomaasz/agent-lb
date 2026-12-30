package com.agentlb.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast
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
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.MuseAccount
import com.agentlb.android.core.MuseAccountsResponse
import com.agentlb.android.core.countMuseRenewCandidates
import com.agentlb.android.core.formatMuseBusyPill
import com.agentlb.android.core.formatMuseDisplayName
import com.agentlb.android.core.formatMuseUsageCheckLine
import com.agentlb.android.core.formatShortDateTime
import com.agentlb.android.core.hasFreshCookielessVmCheck
import com.agentlb.android.core.isMuseAutoRenewCandidate
import com.agentlb.android.core.isMuseBridgeRenewBusy
import com.agentlb.android.core.sortMuseAccounts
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

private enum class MuseQuickFilter(val label: String) {
    ALL("Wszystkie"),
    PROBLEMS("Problemy"),
    NO_GD("Bez GD"),
    LIMIT("Limit"),
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun MuseScreen(
    state: AgentLbUiState,
    onRefresh: () -> Unit,
    onCheckAll: () -> Unit,
    onRenewExpired: () -> Unit,
    onAddAccount: (name: String, email: String?, password: String?, vpnRegion: String?, exchangeDir: String?, autoApproveDriveTools: Boolean) -> Unit,
    onCheckAccount: (MuseAccount, autoApprove: Boolean) -> Unit,
    onCheckDrive: (MuseAccount) -> Unit,
    onRenewAccount: (MuseAccount) -> Unit,
    onSendPrompt: (accountName: String?, prompt: String) -> Unit,
    onBroadcastPrompt: (prompt: String) -> Unit,
    onStartLogin: (MuseAccount) -> Unit,
    onCompleteLogin: () -> Unit,
    onCancelLogin: () -> Unit,
    onStartOauth: (MuseAccount) -> Unit,
    onCancelOauth: () -> Unit,
    onRefreshOauth: (MuseAccount) -> Unit,
    onImportSession: (MuseAccount, String) -> Unit,
    onToggleEnabled: (MuseAccount) -> Unit,
    onToggleAutoApprove: (MuseAccount) -> Unit,
    onRenameAccount: (MuseAccount, String) -> Unit,
    onUpdateEmail: (MuseAccount, String) -> Unit,
    onUpdatePassword: (MuseAccount, String) -> Unit,
    onUpdateRegion: (MuseAccount, String) -> Unit,
    onCopyPassword: (MuseAccount) -> Unit,
    onSetTokenLimit: (MuseAccount, report: Boolean) -> Unit,
    onDeleteAccount: (MuseAccount) -> Unit,
) {
    val context = LocalContext.current
    var query by rememberSaveable { mutableStateOf("") }
    var quickFilterName by rememberSaveable { mutableStateOf(MuseQuickFilter.ALL.name) }
    val quickFilter = remember(quickFilterName) {
        MuseQuickFilter.entries.firstOrNull { it.name == quickFilterName } ?: MuseQuickFilter.ALL
    }

    var showAddDialog by rememberSaveable { mutableStateOf(false) }
    var promptMode by remember { mutableStateOf<MusePromptMode?>(null) }
    var promptTargetAccount by remember { mutableStateOf<MuseAccount?>(null) }
    var renameAccount by remember { mutableStateOf<MuseAccount?>(null) }
    var editEmailAccount by remember { mutableStateOf<MuseAccount?>(null) }
    var editPasswordAccount by remember { mutableStateOf<MuseAccount?>(null) }
    var editRegionAccount by remember { mutableStateOf<MuseAccount?>(null) }
    var importSessionAccount by remember { mutableStateOf<MuseAccount?>(null) }
    var deleteConfirmAccount by remember { mutableStateOf<MuseAccount?>(null) }

    fun copyPlainToClipboard(label: String, text: String) {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
        clipboard.setPrimaryClip(ClipData.newPlainText(label, text))
        Toast.makeText(context, "Skopiowano: $label", Toast.LENGTH_SHORT).show()
    }

    val muse = state.muse
    val allAccounts = remember(muse?.accounts) {
        sortMuseAccounts(muse?.accounts.orEmpty())
    }
    val filteredAccounts = remember(allAccounts, query, quickFilter) {
        allAccounts.filter { acc ->
            val displayName = formatMuseDisplayName(acc)
            val matchesQuery = query.isBlank() ||
                acc.name.contains(query, ignoreCase = true) ||
                displayName.contains(query, ignoreCase = true) ||
                (acc.email?.contains(query, ignoreCase = true) == true) ||
                (acc.googleDriveEmail?.contains(query, ignoreCase = true) == true) ||
                (acc.exchangeDir?.contains(query, ignoreCase = true) == true) ||
                acc.vpnRegion.contains(query, ignoreCase = true)
            val matchesFilter = when (quickFilter) {
                MuseQuickFilter.ALL -> true
                MuseQuickFilter.PROBLEMS -> acc.hasProblem
                MuseQuickFilter.NO_GD -> acc.enabled && acc.googleDriveConnected == false
                MuseQuickFilter.LIMIT -> acc.enabled && (acc.state == "token_limited" || (acc.usage?.weeklyUsedPct ?: 0) >= 100)
            }
            matchesQuery && matchesFilter
        }
    }

    // Active native Muse Code OAuth device-flow modal
    state.museOauthSession?.let { oauth ->
        AlertDialog(
            onDismissRequest = onCancelOauth,
            title = { Text("API OAuth: ${oauth.accountName}") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text = "Kod urządzenia: ${oauth.userCode}",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Bold,
                        color = AgentLbColors.HealthyGreen,
                    )
                    Text(
                        text = "1. Otwórz auth.meta.com w przeglądarce i zatwierdź kod.\n2. Strona nie przekieruje do muse.ai — aplikacja wykryje autoryzację automatycznie.",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                    Button(
                        onClick = {
                            if (AgentLbApiClient.isSafeMetaOAuthUrl(oauth.verificationUrl)) {
                                runCatching {
                                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(oauth.verificationUrl)))
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Otwórz auth.meta.com")
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedButton(
                            onClick = { copyPlainToClipboard("Kod OAuth", oauth.userCode) },
                            modifier = Modifier.weight(1f),
                        ) {
                            Text("Kopiuj kod")
                        }
                        OutlinedButton(
                            onClick = { copyPlainToClipboard("Link auth.meta.com", oauth.verificationUrl) },
                            modifier = Modifier.weight(1f),
                        ) {
                            Text("Kopiuj link")
                        }
                    }
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                        Text(
                            text = oauth.statusText,
                            style = MaterialTheme.typography.labelSmall,
                            color = AgentLbColors.AccentBlue,
                        )
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = onCancelOauth) {
                    Text("Anuluj OAuth")
                }
            },
        )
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
        var nameInput by remember { mutableStateOf("") }
        var emailInput by remember { mutableStateOf("") }
        var passwordInput by remember { mutableStateOf("") }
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
                        label = { Text("Login / nazwa (np. jan@gmail.com lub muse-$nextNum)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (!nameInput.contains('@')) {
                        OutlinedTextField(
                            value = emailInput,
                            onValueChange = { emailInput = it },
                            label = { Text("E-mail konta (opcjonalnie)") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    OutlinedTextField(
                        value = passwordInput,
                        onValueChange = { passwordInput = it },
                        label = { Text("Hasło (opcjonalnie, szyfrowane)") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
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
                        optionLabel = { regId ->
                            val reg = muse?.regions?.get(regId)
                            if (reg != null && !reg.label.isNullOrBlank() && reg.label != regId) {
                                "$regId (${reg.label})"
                            } else {
                                regId
                            }
                        },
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
                        val effectiveEmail = if (nameInput.contains('@')) {
                            nameInput.trim()
                        } else {
                            emailInput.takeIf { it.isNotBlank() }
                        }
                        onAddAccount(
                            nameInput,
                            effectiveEmail,
                            passwordInput.takeIf { it.isNotEmpty() },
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

    // Region picker dialog for existing Muse account
    editRegionAccount?.let { acc ->
        val regionOptions = remember(muse, acc.vpnRegion) {
            (muse?.regions?.keys.orEmpty() + acc.vpnRegion).distinct()
        }
        var selectedRegion by remember(acc.name, acc.vpnRegion) { mutableStateOf(acc.vpnRegion) }
        AlertDialog(
            onDismissRequest = { editRegionAccount = null },
            title = { Text("Region wyjściowy: ${formatMuseDisplayName(acc)}") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "Wybierz region VPN lub połączenie bezpośrednie (direct) dla konta ${acc.name}.",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                    SelectionMenu(
                        label = "Wyjście / region",
                        selected = selectedRegion,
                        options = regionOptions,
                        optionLabel = { regId ->
                            val reg = muse?.regions?.get(regId)
                            buildString {
                                append(regId)
                                if (reg != null) {
                                    if (!reg.country.isNullOrBlank()) append(" · ${reg.country}")
                                    if (!reg.ok) append(" [niedostępny]")
                                }
                            }
                        },
                        onSelect = { selectedRegion = it },
                    )
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        onUpdateRegion(acc, selectedRegion)
                        editRegionAccount = null
                    },
                    enabled = selectedRegion != acc.vpnRegion,
                ) {
                    Text("Zapisz")
                }
            },
            dismissButton = {
                TextButton(onClick = { editRegionAccount = null }) {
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
            MusePromptMode.SINGLE -> "Wyślij prompt: ${promptTargetAccount?.let { formatMuseDisplayName(it) }.orEmpty()}"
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

    // Rename account dialog
    renameAccount?.let { acc ->
        var nameDraft by remember(acc.name) { mutableStateOf(acc.email?.takeIf { it.isNotBlank() } ?: acc.name) }
        AlertDialog(
            onDismissRequest = { renameAccount = null },
            title = { Text("Zmień nazwę: ${acc.name}") },
            text = {
                OutlinedTextField(
                    value = nameDraft,
                    onValueChange = { nameDraft = it },
                    label = { Text("Nowy login / nazwa (np. jan@gmail.com)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        onRenameAccount(acc, nameDraft)
                        renameAccount = null
                    },
                    enabled = nameDraft.trim().isNotEmpty() && nameDraft.trim().lowercase() != acc.name,
                ) {
                    Text("Zapisz")
                }
            },
            dismissButton = {
                TextButton(onClick = { renameAccount = null }) {
                    Text("Anuluj")
                }
            },
        )
    }

    // Edit password dialog
    editPasswordAccount?.let { acc ->
        var pwdDraft by remember(acc.name) { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { editPasswordAccount = null },
            title = { Text("Hasło konta: ${acc.name}") },
            text = {
                OutlinedTextField(
                    value = pwdDraft,
                    onValueChange = { pwdDraft = it },
                    label = { Text("Nowe hasło (puste = usuń hasło)") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        onUpdatePassword(acc, pwdDraft)
                        editPasswordAccount = null
                    },
                ) {
                    Text(if (pwdDraft.isEmpty()) "Usuń hasło" else "Zapisz")
                }
            },
            dismissButton = {
                TextButton(onClick = { editPasswordAccount = null }) {
                    Text("Anuluj")
                }
            },
        )
    }

    // Import session JSON dialog
    importSessionAccount?.let { acc ->
        var jsonDraft by remember(acc.name) { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { importSessionAccount = null },
            title = { Text("Import sesji: ${acc.name}") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = jsonDraft,
                        onValueChange = { jsonDraft = it },
                        label = { Text("JSON cookies (z wtyczki lub Cookie-Editor)") },
                        minLines = 3,
                        maxLines = 6,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedButton(
                        onClick = {
                            val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            val pasted = clipboard?.primaryClip
                                ?.takeIf { it.itemCount > 0 }
                                ?.getItemAt(0)
                                ?.coerceToText(context)
                                ?.toString()
                                .orEmpty()
                            if (pasted.isNotBlank()) jsonDraft = pasted
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Wklej ze schowka")
                    }
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        onImportSession(acc, jsonDraft)
                        importSessionAccount = null
                    },
                    enabled = jsonDraft.isNotBlank(),
                ) {
                    Text("Importuj")
                }
            },
            dismissButton = {
                TextButton(onClick = { importSessionAccount = null }) {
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
                TextButton(
                    onClick = {
                        onUpdateEmail(acc, emailDraft)
                        editEmailAccount = null
                    },
                ) {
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
                    renewAllowed = !state.museRenewUnsupported && muse?.serverAutoRenewSupported != false,
                    onCheckAll = onCheckAll,
                    onRenewExpired = onRenewExpired,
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
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = query,
                        onValueChange = { query = it },
                        placeholder = { Text("Szukaj konta Muse, e-maila, Drive…") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        MuseQuickFilter.entries.forEach { f ->
                            FilterChip(
                                selected = quickFilter == f,
                                onClick = { quickFilterName = f.name },
                                label = { Text(f.label) },
                            )
                        }
                    }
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
                        text = if (quickFilter != MuseQuickFilter.ALL || query.isNotBlank()) {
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
                        (muse.bridgeBusy && muse.bridgeBusyAccount == account.name) ||
                        (state.isMuseLoginBusy && state.museLoginSession?.accountName == account.name) ||
                        (state.isMuseOauthBusy && state.museOauthSession?.accountName == account.name)
                    MuseAccountCard(
                        account = account,
                        isBusy = isBusy,
                        isLoginBusy = state.isMuseLoginBusy,
                        isOauthBusy = state.isMuseOauthBusy,
                        renewAllowed = !state.museRenewUnsupported && muse.serverAutoRenewSupported != false,
                        onCheck = { onCheckAccount(account, false) },
                        onApproveDriveCheck = { onCheckAccount(account, true) },
                        onCheckDrive = { onCheckDrive(account) },
                        onRenewAccount = { onRenewAccount(account) },
                        onSend = {
                            promptTargetAccount = account
                            promptMode = MusePromptMode.SINGLE
                        },
                        onStartLogin = { onStartLogin(account) },
                        onStartOauth = { onStartOauth(account) },
                        onRefreshOauth = { onRefreshOauth(account) },
                        onImportSession = { importSessionAccount = account },
                        onCopyLogin = { copyPlainToClipboard("Login", account.displayLogin) },
                        onCopyPassword = { onCopyPassword(account) },
                        onEditPassword = { editPasswordAccount = account },
                        onEditRegion = { editRegionAccount = account },
                        onRename = { renameAccount = account },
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
    renewAllowed: Boolean,
    onCheckAll: () -> Unit,
    onRenewExpired: () -> Unit,
    onOpenAutoSend: () -> Unit,
    onOpenBroadcast: () -> Unit,
    onOpenAdd: () -> Unit,
) {
    val summary = muse?.summary
    val checkAllBusy = "muse:check-all" in busyKeys ||
        (muse?.bridgeBusy == true && muse.bridgeBusySource == "manual" && muse.bridgeBusyOp == "check-all")
    val renewExpiredBusy = "muse:renew-expired" in busyKeys || isMuseBridgeRenewBusy(muse)
    val renewDueCount = countMuseRenewCandidates(muse)
    val sendBusy = "muse:send:auto" in busyKeys || "muse:broadcast" in busyKeys
    val busyPillText = formatMuseBusyPill(muse)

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

            if (!busyPillText.isNullOrBlank()) {
                StatusPill(busyPillText, AgentLbColors.WarningAmber)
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
                if (renewAllowed && (renewDueCount > 0 || renewExpiredBusy)) {
                    OutlinedButton(
                        onClick = onRenewExpired,
                        enabled = !renewExpiredBusy && muse?.enabled == true,
                    ) {
                        if (renewExpiredBusy) {
                            CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                        } else {
                            Text("Odnów wygasłe ($renewDueCount)")
                        }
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
    isOauthBusy: Boolean,
    renewAllowed: Boolean,
    onCheck: () -> Unit,
    onApproveDriveCheck: () -> Unit,
    onCheckDrive: () -> Unit,
    onRenewAccount: () -> Unit,
    onSend: () -> Unit,
    onStartLogin: () -> Unit,
    onStartOauth: () -> Unit,
    onRefreshOauth: () -> Unit,
    onImportSession: () -> Unit,
    onCopyLogin: () -> Unit,
    onCopyPassword: () -> Unit,
    onEditPassword: () -> Unit,
    onEditRegion: () -> Unit,
    onRename: () -> Unit,
    onToggleEnabled: () -> Unit,
    onToggleAutoApprove: () -> Unit,
    onEditEmail: () -> Unit,
    onSetTokenLimit: (report: Boolean) -> Unit,
    onDelete: () -> Unit,
) {
    var moreExpanded by rememberSaveable(account.name) { mutableStateOf(false) }
    val displayTitle = formatMuseDisplayName(account)
    val (stateLabel, stateColor) = museStateBadge(account)
    val borderColor = when {
        !account.enabled -> AgentLbColors.Border
        account.state == "healthy" && account.hasAnyAuth && !account.awaitingApproval && account.googleDriveConnected != false ->
            AgentLbColors.HealthyGreen.copy(alpha = 0.6f)
        account.state == "token_limited" || account.state == "awaiting_approval" || account.awaitingApproval || account.googleDriveConnected == false ->
            AgentLbColors.WarningAmber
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
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = displayTitle,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = AgentLbColors.TextPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (displayTitle != account.name) {
                        Text(
                            text = account.name,
                            style = MaterialTheme.typography.labelSmall,
                            color = AgentLbColors.TextMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StatusPill(stateLabel, stateColor)
                    if (account.museCodeConnected || account.hasMuseCodeAuth) {
                        StatusPill("API OAuth", AgentLbColors.HealthyGreen)
                    }
                    StatusPill(account.vpnRegion, AgentLbColors.TextMuted)
                }
            }

            // Copyable Login & Password credential row
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = "Login: ${account.displayLogin}",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.TextPrimary,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier.align(Alignment.CenterVertically),
                )
                AssistChip(onClick = onCopyLogin, label = { Text("Kopiuj login") })
                if (account.hasPassword) {
                    AssistChip(onClick = onCopyPassword, label = { Text("Kopiuj hasło") })
                }
            }

            // VM auth cookie expiry / cookieless fresh check status
            if (account.hasSession && account.transport != "http-api") {
                val vmExp = account.vmAuthExpiresAt
                if (!vmExp.isNullOrBlank()) {
                    val formatted = formatShortDateTime(vmExp) ?: vmExp
                    Text(
                        text = if (account.vmAuthExpiringSoon) {
                            "Token VM wkrótce wygaśnie ($formatted)"
                        } else {
                            "Ważność tokenu VM do $formatted"
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = if (account.vmAuthExpiringSoon) AgentLbColors.WarningAmber else AgentLbColors.TextMuted,
                    )
                } else if (account.vmAuthExpiringSoon && account.state != "login_required" && !hasFreshCookielessVmCheck(account)) {
                    Text(
                        text = "Brak tokenu VM — rozważ odnowienie sesji",
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.WarningAmber,
                    )
                }
            }

            if ((account.museCodeConnected || account.hasMuseCodeAuth) && !account.hasSession) {
                Text(
                    text = "API OAuth aktywne (api.meta.ai/v1) · sesja web muse.ai: brak (potrzebna tylko do Google Drive)",
                    style = MaterialTheme.typography.labelSmall,
                    color = AgentLbColors.HealthyGreen,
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

            // Google Drive (including connected email) & auto-approve status row
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                val (gdText, gdColor) = when (account.googleDriveConnected) {
                    true -> {
                        val label = account.googleDriveEmail?.takeIf { it.isNotBlank() }
                            ?.let { "GD: $it" }
                            ?: "Google Drive: połączony"
                        label to AgentLbColors.HealthyGreen
                    }
                    false -> "Google Drive: brak połączenia" to AgentLbColors.ErrorRed
                    null -> "Google Drive: niesprawdzony" to AgentLbColors.TextMuted
                }
                StatusPill(gdText, gdColor)
                StatusPill(
                    text = if (account.autoApproveDriveTools) "Auto-GD: WŁ" else "Auto-GD: WYŁ",
                    color = if (account.autoApproveDriveTools) AgentLbColors.AccentBlue else AgentLbColors.TextMuted,
                )
            }

            // Live usage & limits (with past-reset confirmation awareness)
            account.usage?.let { usage ->
                val pct = usage.weeklyUsedPct
                if (pct != null) {
                    val baseTitle = if (usage.resetDatePassed) {
                        "Ostatni odczyt"
                    } else {
                        usage.plan?.takeIf { it.isNotBlank() } ?: "Limit tygodniowy"
                    }
                    val label = buildString {
                        append(baseTitle)
                        if (!usage.resetDatePassed && !usage.weeklyResetsText.isNullOrBlank()) {
                            append(" · reset ${usage.weeklyResetsText}")
                        }
                    }
                    QuotaBarRow(label = label, usedFraction = pct / 100f)
                }
                if (usage.resetDatePassed) {
                    Text(
                        text = "Data resetu minęła — oczekuje na potwierdzenie odczytu",
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.WarningAmber,
                    )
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

            // Token limit reason / reset status
            if (account.state == "token_limited") {
                val limitText = when {
                    account.tokenLimitResetDatePassed && account.usage?.resetDatePassed != true ->
                        "Data resetu limitu minęła — oczekuje na potwierdzenie"
                    !account.tokenLimitReason.isNullOrBlank() -> "Limit: ${account.tokenLimitReason}"
                    else -> null
                }
                if (!limitText.isNullOrBlank()) {
                    Text(
                        text = limitText,
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.WarningAmber,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            // Outcome of last quota recovery / usage check
            if (account.enabled && account.lastUsageCheck != null &&
                (account.usage?.resetDatePassed == true || account.tokenLimitResetDatePassed || account.lastUsageCheck.result != "read")
            ) {
                formatMuseUsageCheckLine(account.lastUsageCheck)?.let { (line, isProblem) ->
                    Text(
                        text = line,
                        style = MaterialTheme.typography.labelSmall,
                        color = if (isProblem) AgentLbColors.WarningAmber else AgentLbColors.TextMuted,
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

            // Primary & collapsible More action chips
            if (isBusy) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    Text("Wykonywanie operacji…", style = MaterialTheme.typography.labelSmall, color = AgentLbColors.TextMuted)
                }
            } else {
                val showPrimaryRenew = renewAllowed && account.transport != "http-api" &&
                    (isMuseAutoRenewCandidate(account) || account.state == "login_required")
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (account.hasSession) {
                        AssistChip(onClick = onCheck, label = { Text("Sprawdź") })
                        AssistChip(onClick = onCheckDrive, label = { Text("Sprawdź GD") })
                    }
                    if (account.hasSession && (account.awaitingApproval || account.state == "awaiting_approval")) {
                        AssistChip(
                            onClick = onApproveDriveCheck,
                            label = { Text("Zatwierdź Drive", color = AgentLbColors.HealthyGreen) },
                        )
                    }
                    if (showPrimaryRenew) {
                        AssistChip(
                            onClick = onRenewAccount,
                            label = { Text("Odnów sesję", color = AgentLbColors.AccentBlue) },
                        )
                    }
                    if (account.enabled && account.hasSession) {
                        AssistChip(onClick = onSend, label = { Text("Wyślij") })
                    }
                    if (!account.museCodeConnected && !account.hasMuseCodeAuth) {
                        AssistChip(
                            onClick = onStartOauth,
                            enabled = !isOauthBusy,
                            label = { Text("API OAuth", color = AgentLbColors.AccentBlue) },
                        )
                    }
                    AssistChip(
                        onClick = { moreExpanded = !moreExpanded },
                        label = { Text(if (moreExpanded) "Mniej ▴" else "Więcej ▾") },
                    )
                }

                if (moreExpanded) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (account.museCodeConnected || account.hasMuseCodeAuth) {
                            AssistChip(
                                onClick = onStartOauth,
                                enabled = !isOauthBusy,
                                label = { Text("Odnów OAuth", color = AgentLbColors.AccentBlue) },
                            )
                            AssistChip(onClick = onRefreshOauth, label = { Text("Odśwież API") })
                        }
                        if (renewAllowed && !showPrimaryRenew && account.transport != "http-api") {
                            AssistChip(onClick = onRenewAccount, label = { Text("Odnów sesję (auto)") })
                        }
                        AssistChip(onClick = onImportSession, label = { Text("Import sesji") })
                        AssistChip(
                            onClick = onStartLogin,
                            enabled = !isLoginBusy,
                            label = { Text(if (account.hasSession) "Odnów (noVNC)" else "Logowanie (noVNC)") },
                        )
                        AssistChip(onClick = onEditRegion, label = { Text("Region (${account.vpnRegion})") })
                        AssistChip(
                            onClick = onEditPassword,
                            label = { Text(if (account.hasPassword) "Zmień hasło" else "Ustaw hasło") },
                        )
                        AssistChip(onClick = onRename, label = { Text("Zmień nazwę") })
                        AssistChip(onClick = onEditEmail, label = { Text("E-mail") })
                        AssistChip(
                            onClick = onToggleAutoApprove,
                            label = { Text(if (account.autoApproveDriveTools) "Wył. Auto-GD" else "Wł. Auto-GD") },
                        )
                        AssistChip(
                            onClick = { onSetTokenLimit(account.state != "token_limited") },
                            label = { Text(if (account.state == "token_limited") "Wyczyść limit" else "Zgłoś limit") },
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
                            onClick = onDelete,
                            label = { Text("Usuń", color = AgentLbColors.ErrorRed) },
                        )
                    }
                }
            }
        }
    }
}

internal fun museStateBadge(account: MuseAccount): Pair<String, Color> = when {
    !account.enabled || account.state == "disabled" -> "Wyłączone" to AgentLbColors.TextMuted
    account.state == "healthy" && account.hasAnyAuth -> "Zalogowane" to AgentLbColors.HealthyGreen
    account.state == "awaiting_approval" || account.awaitingApproval -> "Zatwierdzenie" to AgentLbColors.WarningAmber
    account.state == "token_limited" -> "Limit tokenów" to AgentLbColors.WarningAmber
    account.state == "vpn_unavailable" -> "Brak VPN" to AgentLbColors.ErrorRed
    account.state == "login_required" || !account.hasAnyAuth -> "Wymaga logowania" to AgentLbColors.ErrorRed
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
