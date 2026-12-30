package com.agentlb.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgentLbApiException
import com.agentlb.android.core.ClientGroupAccountSummary
import com.agentlb.android.core.ClientGroupEntry
import com.agentlb.android.core.ClientGroupsResponse
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.ui.theme.AgentLbColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
internal fun ClientGroupsScreen(
    config: ServerConfig,
    api: AgentLbApiClient,
    onBack: () -> Unit,
    onAccountsChanged: () -> Unit,
) {
    key(config.activeProfileId, api) {
        ClientGroupsContent(
            config = config,
            api = api,
            onBack = onBack,
            onAccountsChanged = onAccountsChanged,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ClientGroupsContent(
    config: ServerConfig,
    api: AgentLbApiClient,
    onBack: () -> Unit,
    onAccountsChanged: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var snapshot by remember { mutableStateOf<ClientGroupsResponse?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var confirmation by remember { mutableStateOf<String?>(null) }
    var creating by remember { mutableStateOf(false) }
    var editingGroup by remember { mutableStateOf<ClientGroupEntry?>(null) }
    var deletingGroup by remember { mutableStateOf<ClientGroupEntry?>(null) }

    suspend fun reload() {
        error = null
        val res = api.fetchClientGroups(config)
        if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się pobrać grup klientów")
        snapshot = res
    }

    fun runAction(success: String? = null, block: suspend () -> Unit = {}) {
        if (busy) return
        busy = true
        error = null
        confirmation = null
        scope.launch {
            try {
                block()
                reload()
                if (success != null) {
                    confirmation = success
                    onAccountsChanged()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = when ((e as? AgentLbApiException)?.httpStatus) {
                    401, 403 -> "Zarządzanie grupami klientów wymaga klucza administratora."
                    else -> e.message ?: "Operacja na grupach klientów nie powiodła się."
                }
            } finally {
                busy = false
            }
        }
    }

    LaunchedEffect(Unit) { runAction() }

    val groups = snapshot?.groups.orEmpty().sortedBy { it.name.lowercase() }
    val clients = snapshot?.clients.orEmpty().sorted()
    val accounts = snapshot?.accounts.orEmpty()
    val accountsById = remember(accounts) { accounts.associateBy { it.id } }

    Column(Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "Wróć")
            }
            Text("Grupy klientów", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
            IconButton(onClick = { runAction() }, enabled = !busy) {
                Icon(Icons.Rounded.Refresh, contentDescription = "Odśwież grupy")
            }
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "Grupy: ${groups.size} · Urządzenia: ${clients.size} · Profile: ${accounts.size}",
                style = MaterialTheme.typography.bodySmall,
                color = AgentLbColors.TextMuted,
            )
            Button(onClick = { creating = true }, enabled = !busy && snapshot != null) {
                Icon(Icons.Rounded.Add, contentDescription = null)
                Text("Nowa grupa")
            }
        }

        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())

        (error ?: confirmation)?.let { msg ->
            Text(
                text = msg,
                color = if (error != null) AgentLbColors.ErrorRed else AgentLbColors.HealthyGreen,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }

        LazyColumn(
            modifier = Modifier.weight(1f),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (groups.isEmpty() && !busy) {
                item {
                    Card(
                        colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
                        border = BorderStroke(1.dp, AgentLbColors.Border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = "Brak grup klientów. Utwórz grupę (np. „Zespół dev” lub „Stacje domowe”), aby zbiorczo przydzielać profile kont.",
                            style = MaterialTheme.typography.bodySmall,
                            color = AgentLbColors.TextMuted,
                            modifier = Modifier.padding(16.dp),
                        )
                    }
                }
            } else {
                items(groups, key = { it.name }) { group ->
                    Card(
                        colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
                        border = BorderStroke(1.dp, AgentLbColors.Border),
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
                                Text(
                                    text = group.name,
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.Bold,
                                )
                                StatusPill(
                                    text = "${group.clients.size} urz. · ${group.accountIds.size} prof.",
                                    color = AgentLbColors.AccentBlue,
                                )
                            }

                            Text(
                                text = "Urządzenia: " + if (group.clients.isEmpty()) "brak" else group.clients.joinToString(", "),
                                style = MaterialTheme.typography.bodySmall,
                                color = AgentLbColors.TextMuted,
                            )

                            val profileNames = group.accountIds.mapNotNull { id ->
                                accountsById[id]?.let { "${it.name} (${it.provider})" }
                            }
                            if (profileNames.isNotEmpty()) {
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    profileNames.forEach { label ->
                                        StatusPill(label, AgentLbColors.HealthyGreen)
                                    }
                                }
                            } else {
                                Text(
                                    text = "Przypisane profile: brak",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = AgentLbColors.TextMuted,
                                )
                            }

                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                OutlinedButton(
                                    onClick = { editingGroup = group },
                                    enabled = !busy,
                                ) { Text("Edytuj") }
                                TextButton(
                                    onClick = { deletingGroup = group },
                                    enabled = !busy,
                                ) { Text("Usuń", color = AgentLbColors.ErrorRed) }
                            }
                        }
                    }
                }
            }
        }
    }

    if (creating || editingGroup != null) {
        val current = editingGroup
        ClientGroupEditorDialog(
            existing = current,
            allClients = clients,
            allAccounts = accounts,
            onDismiss = {
                creating = false
                editingGroup = null
            },
            onSave = { newName, chosenClients, addIds, removeIds ->
                val prevName = current?.name
                creating = false
                editingGroup = null
                runAction(
                    success = if (prevName == null) "Utworzono grupę „$newName”." else "Zapisano grupę „$newName”.",
                ) {
                    val res = api.saveClientGroup(
                        config = config,
                        name = newName,
                        previousName = prevName,
                        clients = chosenClients,
                        addAccountIds = addIds,
                        removeAccountIds = removeIds,
                    )
                    if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się zapisać grupy")
                }
            },
        )
    }

    deletingGroup?.let { target ->
        AlertDialog(
            onDismissRequest = { deletingGroup = null },
            title = { Text("Usunąć grupę „${target.name}”?") },
            text = {
                Text(
                    text = "Grupa zostanie usunięta ze wszystkich przypisanych profili (${target.accountIds.size}). Profile pozostaną w trybie ograniczonym (fail-closed).",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.TextMuted,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        deletingGroup = null
                        runAction(success = "Usunięto grupę „${target.name}”.") {
                            val res = api.deleteClientGroup(config, target.name)
                            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się usunąć grupy")
                        }
                    },
                ) { Text("Usuń", color = AgentLbColors.ErrorRed) }
            },
            dismissButton = {
                TextButton(onClick = { deletingGroup = null }) { Text("Anuluj") }
            },
        )
    }
}

@Composable
private fun ClientGroupEditorDialog(
    existing: ClientGroupEntry?,
    allClients: List<String>,
    allAccounts: List<ClientGroupAccountSummary>,
    onDismiss: () -> Unit,
    onSave: (name: String, clients: List<String>, addAccountIds: List<String>, removeAccountIds: List<String>) -> Unit,
) {
    val initialAccounts = remember(existing) { existing?.accountIds.orEmpty().toSet() }
    var name by remember(existing) { mutableStateOf(existing?.name.orEmpty()) }
    var selectedClients by remember(existing) { mutableStateOf(existing?.clients.orEmpty().toSet()) }
    var selectedAccounts by remember(existing) { mutableStateOf(initialAccounts) }
    val clientOptions = remember(allClients, existing) {
        (allClients + existing?.clients.orEmpty()).distinct().sorted()
    }
    val trimmedName = name.trim()

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (existing == null) "Nowa grupa klientów" else "Edytuj grupę: ${existing.name}") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 460.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("Nazwa grupy") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )

                HorizontalDivider(color = AgentLbColors.Border)
                Text(
                    text = "Urządzenia w grupie (${selectedClients.size}/${clientOptions.size})",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                )
                if (clientOptions.isEmpty()) {
                    Text(
                        text = "Brak nazwanych kluczy klientów na serwerze.",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                } else {
                    clientOptions.forEach { clientName ->
                        val checked = clientName in selectedClients
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable {
                                    selectedClients = if (checked) selectedClients - clientName else selectedClients + clientName
                                },
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Checkbox(
                                checked = checked,
                                onCheckedChange = { isChecked ->
                                    selectedClients = if (isChecked) selectedClients + clientName else selectedClients - clientName
                                },
                            )
                            Text(clientName, style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                }

                HorizontalDivider(color = AgentLbColors.Border)
                Text(
                    text = "Przypisane profile kont (${selectedAccounts.size}/${allAccounts.size})",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                )
                if (allAccounts.isEmpty()) {
                    Text(
                        text = "Brak profili kont w puli.",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                } else {
                    allAccounts.forEach { acc ->
                        val checked = acc.id in selectedAccounts
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable {
                                    selectedAccounts = if (checked) selectedAccounts - acc.id else selectedAccounts + acc.id
                                },
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Checkbox(
                                checked = checked,
                                onCheckedChange = { isChecked ->
                                    selectedAccounts = if (isChecked) selectedAccounts + acc.id else selectedAccounts - acc.id
                                },
                            )
                            Column {
                                Text(acc.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                                Text(
                                    text = "${acc.provider} · ${if (acc.restricted) "ograniczony" else "otwarty"}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = AgentLbColors.TextMuted,
                                )
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    val addIds = (selectedAccounts - initialAccounts).toList()
                    val removeIds = (initialAccounts - selectedAccounts).toList()
                    onSave(trimmedName, selectedClients.sorted(), addIds, removeIds)
                },
                enabled = trimmedName.isNotEmpty() && trimmedName.length <= 80,
            ) { Text("Zapisz") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Anuluj") }
        },
    )
}
