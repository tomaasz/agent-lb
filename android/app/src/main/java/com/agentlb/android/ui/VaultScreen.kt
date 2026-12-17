package com.agentlb.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgentLbApiException
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.VaultCandidate
import com.agentlb.android.core.VaultConfig
import com.agentlb.android.core.VaultConfigResponse
import com.agentlb.android.core.VaultDiscoveryResponse
import com.agentlb.android.core.VaultReference
import com.agentlb.android.core.canSendVaultToken
import com.agentlb.android.core.discoverVault
import com.agentlb.android.core.fetchVaultConfig
import com.agentlb.android.core.importVaultItem
import com.agentlb.android.core.saveVaultConfig
import com.agentlb.android.core.testVaultConnection
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
internal fun VaultScreen(
    config: ServerConfig,
    api: AgentLbApiClient,
    onBack: () -> Unit,
    onAccountsChanged: () -> Unit,
    onStartOAuth: ((String) -> Unit)? = null,
) {
    key(config.activeProfile, api) {
        VaultAdminContent(
            config = config,
            api = api,
            onBack = onBack,
            onAccountsChanged = onAccountsChanged,
            onStartOAuth = onStartOAuth,
        )
    }
}

@Composable
private fun VaultAdminContent(
    config: ServerConfig,
    api: AgentLbApiClient,
    onBack: () -> Unit,
    onAccountsChanged: () -> Unit,
    onStartOAuth: ((String) -> Unit)? = null,
) {
    val scope = rememberCoroutineScope()
    var status by remember { mutableStateOf<VaultConfigResponse?>(null) }
    var busy by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var report by remember { mutableStateOf<VaultDiscoveryResponse?>(null) }
    var testedVaults by remember { mutableStateOf(emptyList<VaultReference>()) }
    var confirmProbe by remember { mutableStateOf(false) }
    var confirmImport by remember { mutableStateOf<VaultCandidate?>(null) }
    var imported by remember { mutableStateOf(emptySet<Pair<String?, String>>()) }
    val current = status

    fun runAction(progress: String, action: suspend () -> Unit) {
        if (busy != null) return
        busy = progress
        error = null
        notice = null
        scope.launch {
            try {
                action()
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                error = vaultError(failure)
            } finally {
                busy = null
            }
        }
    }

    fun load() = runAction("Pobieranie konfiguracji 1Password…") {
        status = api.fetchVaultConfig(config)
    }

    fun scan(probe: Boolean) = runAction("Skanowanie sejfów…") {
        report = api.discoverVault(config, probe)
        imported = emptySet()
    }

    LaunchedEffect(Unit) { load() }

    if (confirmProbe) {
        AlertDialog(
            onDismissRequest = { confirmProbe = false },
            title = { Text("Sprawdzić klucze i tokeny?") },
            text = { Text("Serwer wyśle żądania testowe do dostawców. Test może zużyć część limitu.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmProbe = false
                    scan(probe = true)
                }) { Text("Sprawdź") }
            },
            dismissButton = { TextButton(onClick = { confirmProbe = false }) { Text("Anuluj") } },
        )
    }
    confirmImport?.let { candidate ->
        AlertDialog(
            onDismissRequest = { confirmImport = null },
            title = { Text("Zapisać konto w puli?") },
            text = {
                Text("Serwer pobierze dane wpisu „${candidate.displayName}”. Jeśli znajdzie pasujące konto, zaktualizuje je.")
            },
            confirmButton = {
                TextButton(onClick = {
                    confirmImport = null
                    runAction("Zapisywanie konta w puli…") {
                        val result = api.importVaultItem(config, candidate)
                        imported = imported + (candidate.vaultId to candidate.itemId)
                        notice = if (result.action == "updated") {
                            "Zaktualizowano konto „${result.account.name}”."
                        } else {
                            "Dodano konto „${result.account.name}”."
                        }
                        onAccountsChanged()
                    }
                }) { Text("Zapisz w puli") }
            },
            dismissButton = { TextButton(onClick = { confirmImport = null }) { Text("Anuluj") } },
        )
    }

    Column(modifier = Modifier.fillMaxSize()) {
        Column(modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("1Password", style = MaterialTheme.typography.headlineSmall)
                TextButton(onClick = onBack) { Text("Wróć") }
            }
            busy?.let {
                LinearProgressIndicator(Modifier.fillMaxWidth())
                Text(it, modifier = Modifier.padding(top = 8.dp))
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            notice?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
            if (current == null && busy == null) {
                OutlinedButton(onClick = { load() }) { Text("Wczytaj konfigurację") }
            }
        }
        LazyColumn(
            modifier = Modifier.weight(1f),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (current != null) {
                item {
                    VaultSettings(
                        status = current,
                        editingEnabled = busy == null,
                        canSendToken = config.canSendVaultToken(),
                        testedVaults = testedVaults,
                        onSave = { draft, token, useEnvironment ->
                            runAction("Zapisywanie ustawień 1Password…") {
                                status = api.saveVaultConfig(config, draft, token, useEnvironment)
                                report = null
                                imported = emptySet()
                                testedVaults = emptyList()
                                notice = "Zapisano ustawienia 1Password."
                            }
                        },
                        onTest = { draft, token, useEnvironment ->
                            runAction("Sprawdzanie połączenia z 1Password…") {
                                testedVaults = emptyList()
                                testedVaults = api.testVaultConnection(config, draft, token, useEnvironment).vaults
                                notice = if (testedVaults.isEmpty()) {
                                    "Połączenie działa. Token nie ma dostępu do żadnego sejfu."
                                } else {
                                    "Połączenie działa. Dostępne sejfy — ${testedVaults.size}."
                                }
                            }
                        },
                        onScan = { scan(probe = false) },
                        onProbe = { confirmProbe = true },
                    )
                }
            }
            report?.let { result ->
                item { VaultSummary(result) }
                items(result.candidates, key = { "${it.vaultId.orEmpty()}:${it.itemId}" }) { candidate ->
                    VaultCandidateCard(
                        candidate = candidate,
                        enabled = busy == null,
                        alreadyImported = (candidate.vaultId to candidate.itemId) in imported,
                        onImport = { confirmImport = candidate },
                        onStartOAuth = onStartOAuth,
                    )
                }
            }
        }
    }
}

@Composable
private fun VaultSettings(
    status: VaultConfigResponse,
    editingEnabled: Boolean,
    canSendToken: Boolean,
    testedVaults: List<VaultReference>,
    onSave: (VaultConfig, String, Boolean) -> Unit,
    onTest: (VaultConfig, String, Boolean) -> Unit,
    onScan: () -> Unit,
    onProbe: () -> Unit,
) {
    val saved = status.config
    val savedConnectUrl = saved.connectUrl.takeUnless { saved.connectUrlSource == "env" }
    var enabled by remember(status) { mutableStateOf(saved.enabled) }
    var mode by remember(status) { mutableStateOf(saved.mode) }
    var vaults by remember(status) { mutableStateOf(saved.vaults.joinToString("\n")) }
    var tag by remember(status) { mutableStateOf(saved.tag.orEmpty()) }
    var opBinary by remember(status) { mutableStateOf(saved.opBinary) }
    var connectUrl by remember(status) { mutableStateOf(savedConnectUrl.orEmpty()) }
    var allowPrivate by remember(status) { mutableStateOf(saved.allowPrivateConnect) }
    var token by remember(status, mode) { mutableStateOf("") }
    var useEnvironmentToken by remember(status, mode) { mutableStateOf(false) }
    val tokenSource = if (mode == "connect") saved.connectTokenSource else saved.serviceAccountTokenSource
    val environmentToken = if (mode == "connect") "OP_CONNECT_TOKEN" else "OP_SERVICE_ACCOUNT_TOKEN"
    val draft = saved.copy(
        enabled = enabled,
        mode = mode,
        vaults = vaults.lineSequence().map(String::trim).filter(String::isNotEmpty).distinct().toList(),
        tag = tag.trim().ifEmpty { null },
        opBinary = opBinary.trim().ifEmpty { "op" },
        connectUrl = connectUrl.trim().ifEmpty { null },
        allowPrivateConnect = allowPrivate,
    )
    val dirty = draft != saved.copy(connectUrl = savedConnectUrl) || token.isNotBlank() || useEnvironmentToken
    val canScan = editingEnabled && saved.enabled && !dirty

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Ustawienia sejfów", style = MaterialTheme.typography.titleMedium)
        VaultSwitch("Włącz integrację", enabled, editingEnabled) { enabled = it }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(
                selected = mode == "cli",
                enabled = editingEnabled,
                onClick = { mode = "cli" },
                label = { Text("1Password CLI") },
            )
            FilterChip(
                selected = mode == "connect",
                enabled = editingEnabled,
                onClick = { mode = "connect" },
                label = { Text("Connect") },
            )
        }
        if (mode == "connect") {
            OutlinedTextField(
                value = connectUrl,
                onValueChange = { connectUrl = it },
                modifier = Modifier.fillMaxWidth(),
                enabled = editingEnabled,
                singleLine = true,
                label = { Text("Adres Connect") },
                supportingText = {
                    if (saved.connectUrlSource == "env" && saved.connectUrl != null) {
                        Text("Adres z OP_CONNECT_HOST — ${saved.connectUrl}")
                    } else {
                        Text("Puste pole używa OP_CONNECT_HOST z serwera. Wpisz sam adres, bez danych logowania.")
                    }
                },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            )
            VaultSwitch("Zezwól na prywatny adres Connect", allowPrivate, editingEnabled) { allowPrivate = it }
        } else {
            OutlinedTextField(
                value = opBinary,
                onValueChange = { opBinary = it },
                modifier = Modifier.fillMaxWidth(),
                enabled = editingEnabled,
                singleLine = true,
                label = { Text("Ścieżka do programu op na serwerze") },
            )
            status.cli?.let {
                Text(if (it.available) "Program op dostępny · ${it.version.orEmpty()}" else "Program op niedostępny")
            }
        }
        Text(
            when (tokenSource) {
                "config" -> "Token zapisany na serwerze."
                "env" -> "Serwer używa zmiennej $environmentToken."
                else -> "Brak tokenu. Możesz ustawić $environmentToken na serwerze."
            },
        )
        if (tokenSource == "config") {
            VaultSwitch("Użyj $environmentToken zamiast zapisanego tokenu", useEnvironmentToken, editingEnabled) {
                useEnvironmentToken = it
                if (it) token = ""
            }
            if (useEnvironmentToken) {
                Text("Zapisanie ustawień usunie dotychczasowy token z konfiguracji serwera.")
            }
        }
        if (canSendToken && !useEnvironmentToken) {
            OutlinedTextField(
                value = token,
                onValueChange = { token = it },
                modifier = Modifier.fillMaxWidth(),
                enabled = editingEnabled,
                singleLine = true,
                label = { Text("Nowy token 1Password") },
                supportingText = { Text("Puste pole zachowuje obecny token.") },
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            )
        } else if (!canSendToken) {
            Text("Do wpisania tokenu w aplikacji potrzebny jest adres HTTPS serwera Agent LB.")
        }
        OutlinedTextField(
            value = vaults,
            onValueChange = { vaults = it },
            modifier = Modifier.fillMaxWidth(),
            enabled = editingEnabled,
            label = { Text("Sejfy do skanowania") },
            supportingText = { Text("Jedna nazwa lub ID na wiersz. Puste pole skanuje wszystkie dostępne sejfy.") },
        )
        OutlinedTextField(
            value = tag,
            onValueChange = { tag = it },
            modifier = Modifier.fillMaxWidth(),
            enabled = editingEnabled,
            singleLine = true,
            label = { Text("Tag (opcjonalny)") },
        )
        Button(
            onClick = { onSave(draft, token, useEnvironmentToken) },
            modifier = Modifier.fillMaxWidth(),
            enabled = editingEnabled && dirty,
        ) { Text("Zapisz ustawienia") }
        OutlinedButton(
            onClick = { onTest(draft, token, useEnvironmentToken) },
            modifier = Modifier.fillMaxWidth(),
            enabled = editingEnabled,
        ) { Text("Sprawdź połączenie") }
        if (testedVaults.isNotEmpty()) {
            val names = testedVaults.joinToString { it.name.ifBlank { it.id } }
            Text("Dostępne sejfy — $names")
        }
        Text("Skanowanie kont", style = MaterialTheme.typography.titleMedium)
        if (!saved.enabled || dirty) {
            Text("Włącz integrację i zapisz ustawienia, aby skanować sejfy.")
        }
        OutlinedButton(
            onClick = onScan,
            modifier = Modifier.fillMaxWidth(),
            enabled = canScan,
        ) { Text("Skanuj wpisy") }
        OutlinedButton(
            onClick = onProbe,
            modifier = Modifier.fillMaxWidth(),
            enabled = canScan,
        ) { Text("Skanuj i sprawdź klucze") }
    }
}

@Composable
private fun VaultSwitch(
    label: String,
    checked: Boolean,
    enabled: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, modifier = Modifier.weight(1f))
        Switch(
            checked = checked,
            onCheckedChange = onCheckedChange,
            enabled = enabled,
            modifier = Modifier.semantics { contentDescription = label },
        )
    }
}

@Composable
private fun VaultSummary(report: VaultDiscoveryResponse) {
    val counts = report.counts
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text("Wynik skanowania", style = MaterialTheme.typography.titleMedium)
        Text(if (report.probed) "Test u dostawców włączony" else "Skan wpisów bez testu u dostawców")
        Text("Wpisy ${counts.total} · Do dodania ${counts.recommended} · Do aktualizacji ${counts.updateRecommended}")
        Text("Logowanie ${counts.needsOauth} · W puli ${counts.alreadyInPool} · Limit ${counts.quotaLimited} · Błędne ${counts.invalid}")
        if (report.scannedVaults.isNotEmpty()) {
            Text(report.scannedVaults.joinToString { it.name.ifBlank { it.id } })
        }
        if (report.candidates.isEmpty()) Text("Brak pasujących wpisów.")
    }
}

@Composable
private fun VaultCandidateCard(
    candidate: VaultCandidate,
    enabled: Boolean,
    alreadyImported: Boolean,
    onImport: () -> Unit,
    onStartOAuth: ((String) -> Unit)?,
) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Text(candidate.displayName, style = MaterialTheme.typography.titleMedium)
            Text("${vaultProviderName(candidate.provider)} · ${vaultCredentialLabel(candidate.credentialKind)}")
            Text(
                if (alreadyImported) "Zapisano w puli" else vaultRecommendation(candidate.recommendation),
                style = MaterialTheme.typography.labelLarge,
            )
            val metadata = listOfNotNull(candidate.vaultName, candidate.email?.takeIf { it != candidate.displayName })
            if (metadata.isNotEmpty()) Text(metadata.joinToString(" · "))
            candidate.poolMatch?.accountName?.let { Text("Konto w puli — $it") }
            candidate.probeResult?.takeIf { it.tested }?.let {
                val result = if (it.ok) "Test zakończony pomyślnie" else "Test nie powiódł się"
                val detail = when (it.reason) {
                    "timeout" -> " · przekroczono czas oczekiwania"
                    "network_error" -> " · błąd połączenia"
                    else -> it.status?.let { status -> " (HTTP $status)" }.orEmpty()
                }
                Text(result + detail)
            }
            val reasons = candidate.reasons.mapNotNull(::vaultReason).distinct()
            if (reasons.isNotEmpty()) Text(reasons.joinToString(" · "))
            if (candidate.canImport && !alreadyImported) {
                Button(onClick = onImport, enabled = enabled) {
                    Text(if (candidate.action == "update") "Zaktualizuj konto" else "Dodaj do puli")
                }
            } else if (candidate.action in setOf("start_oauth", "start_muse_login") && candidate.provider in setOf("agy", "codex", "anthropic", "muse")) {
                if ((candidate.provider == "agy" || candidate.provider == "muse") && onStartOAuth != null) {
                    Text(
                        if (candidate.provider == "muse") {
                            "Zaloguj konto Muse ręcznie przez noVNC w zakładce „Muse”."
                        } else {
                            "Zaloguj się u dostawcy na to samo konto."
                        },
                    )
                    OutlinedButton(onClick = { onStartOAuth(candidate.provider) }, enabled = enabled) {
                        Text(if (candidate.provider == "muse") "Przejdź do Muse" else "Przejdź do logowania")
                    }
                } else if (candidate.provider == "agy") {
                    Text("Zaloguj się na to samo konto w zakładce „AGY Google”.")
                } else if (candidate.provider == "muse") {
                    Text("Zaloguj konto Muse w zakładce „Muse” przez noVNC.")
                } else {
                    Text("Dodaj to konto przez logowanie OAuth w panelu WWW serwera.")
                }
            }
        }
    }
}

private fun vaultError(failure: Exception): String {
    if (failure is IllegalArgumentException && !failure.message.isNullOrBlank()) {
        return failure.message!!
    }
    return when ((failure as? AgentLbApiException)?.httpStatus) {
        400 -> "Sprawdź ustawienia 1Password lub wybierz inny wpis."
        401, 403 -> "Do obsługi 1Password potrzebny jest dostęp administratora."
        404 -> "Ten serwer nie udostępnia integracji z 1Password."
        409 -> "Serwer już skanuje sejfy. Spróbuj ponownie za chwilę."
        502 -> "Serwer nie mógł wykonać operacji w 1Password. Sprawdź połączenie i uprawnienia do sejfów."
        else -> "Operacja 1Password nie powiodła się. Sprawdź ustawienia i połączenie z serwerem."
    }
}

private fun vaultProviderName(provider: String): String = when (provider) {
    "anthropic" -> "Claude"
    "codex" -> "Codex"
    "grok" -> "Grok"
    "byok" -> "BYOK"
    "agy" -> "Google / AGY"
    "muse" -> "Meta Muse"
    else -> "Nieznany dostawca"
}

private fun vaultCredentialLabel(kind: String): String = when (kind) {
    "api_key" -> "Klucz API"
    "oauth_token" -> "Token OAuth"
    "login_only" -> "Login i hasło"
    else -> "Nieznany typ danych"
}

private fun vaultRecommendation(recommendation: String): String = when (recommendation) {
    "recommended" -> "Warto dodać"
    "update_recommended" -> "Warto zaktualizować"
    "needs_oauth" -> "Wymaga logowania"
    "needs_guided_login" -> "Wymaga logowania noVNC"
    "already_in_pool" -> "Już w puli"
    "quota_limited" -> "Limit zapytań"
    "invalid" -> "Nieprawidłowy wpis"
    else -> "Brak rekomendacji"
}

private fun vaultReason(reason: String): String? = when (reason) {
    "live_probe_passed" -> "Test u dostawcy przeszedł"
    "not_probed_yet" -> "Klucz nie został sprawdzony u dostawcy"
    "guided_oauth_required" -> "Dostawca wymaga logowania"
    "guided_muse_login_required" -> "Wymaga ręcznego logowania Muse (noVNC)"
    "missing_access_token_oauth_required" -> "Brak tokenu dostępu"
    "replaces_unhealthy_pool_account" -> "Może zastąpić konto z błędem"
    "pool_account_needs_attention", "pool_account_needs_relogin" -> "Konto w puli wymaga uwagi"
    "upstream_429_quota_limited", "quota_limited" -> "Dostawca zgłasza limit zapytań"
    "high_quota_utilization" -> "Prawie wykorzystany limit"
    "auth_failed" -> "Dostawca odrzucił logowanie"
    "unrecognized_item" -> "Nie rozpoznano danych wpisu"
    else -> null
}
