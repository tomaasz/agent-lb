package com.agentlb.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AccountAccessResponse
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.PoolAccount
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.ui.theme.AgentLbColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

private enum class AccessListFilter(val label: String) {
    ALL("Wszystkie"),
    SELECTED("Zaznaczone"),
    UNSELECTED("Niezaznaczone"),
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ProfileAccessDialog(
    account: PoolAccount,
    config: ServerConfig,
    api: AgentLbApiClient,
    onDismiss: () -> Unit,
    onSaved: (String) -> Unit,
    onOpenClientGroups: () -> Unit,
) {
    val accountId = account.id ?: return
    val scope = rememberCoroutineScope()
    var loading by remember { mutableStateOf(true) }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var accessData by remember { mutableStateOf<AccountAccessResponse?>(null) }

    var restricted by remember { mutableStateOf(account.restrictedAccess) }
    var selectedClients by remember { mutableStateOf<Set<String>>(emptySet()) }
    var selectedGroups by remember { mutableStateOf<Set<String>>(emptySet()) }
    var search by remember { mutableStateOf("") }
    var filter by remember { mutableStateOf(AccessListFilter.ALL) }

    LaunchedEffect(accountId, config.activeProfileId) {
        loading = true
        error = null
        try {
            val res = api.fetchAccountAccess(config, accountId)
            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się pobrać ustawień dostępu")
            accessData = res
            restricted = res.restricted
            selectedClients = res.allowedClients.orEmpty().toSet()
            selectedGroups = res.allowedClientGroups.orEmpty().toSet()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = e.message ?: "Błąd pobierania dostępu profilu"
        } finally {
            loading = false
        }
    }

    val allClients = remember(accessData, selectedClients) {
        (accessData?.clients.orEmpty() + selectedClients).distinct().sorted()
    }
    val allGroups = remember(accessData) {
        accessData?.groups.orEmpty().sortedBy { it.name.lowercase() }
    }

    val filteredGroups = remember(allGroups, selectedGroups, search, filter) {
        val q = search.trim()
        allGroups.filter { g ->
            val isSel = g.name in selectedGroups
            val matchesFilter = when (filter) {
                AccessListFilter.ALL -> true
                AccessListFilter.SELECTED -> isSel
                AccessListFilter.UNSELECTED -> !isSel
            }
            val matchesQuery = q.isEmpty() ||
                g.name.contains(q, ignoreCase = true) ||
                g.clients.any { it.contains(q, ignoreCase = true) }
            matchesFilter && matchesQuery
        }
    }

    val filteredClients = remember(allClients, selectedClients, search, filter) {
        val q = search.trim()
        allClients.filter { name ->
            val isSel = name in selectedClients
            val matchesFilter = when (filter) {
                AccessListFilter.ALL -> true
                AccessListFilter.SELECTED -> isSel
                AccessListFilter.UNSELECTED -> !isSel
            }
            val matchesQuery = q.isEmpty() || name.contains(q, ignoreCase = true)
            matchesFilter && matchesQuery
        }
    }

    AlertDialog(
        onDismissRequest = { if (!saving) onDismiss() },
        title = {
            Column {
                Text("Dostęp do profilu")
                Text(
                    text = account.name,
                    style = MaterialTheme.typography.labelMedium,
                    color = AgentLbColors.AccentBlue,
                )
            }
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 460.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (loading) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                        Text("Ładowanie uprawnień…", style = MaterialTheme.typography.bodySmall)
                    }
                } else {
                    if (!error.isNullOrBlank()) {
                        Text(
                            text = error!!,
                            style = MaterialTheme.typography.bodySmall,
                            color = AgentLbColors.ErrorRed,
                        )
                    }

                    // Mode cards: Unrestricted vs Restricted
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        AccessModeCard(
                            title = "Wszystkie",
                            subtitle = "Każdy klient",
                            selected = !restricted,
                            onClick = { restricted = false },
                            modifier = Modifier.weight(1f),
                        )
                        AccessModeCard(
                            title = "Tylko wybrane",
                            subtitle = "${selectedGroups.size} gr. · ${selectedClients.size} urz.",
                            selected = restricted,
                            onClick = { restricted = true },
                            modifier = Modifier.weight(1f),
                        )
                    }

                    if (restricted) {
                        if (selectedClients.isEmpty() && selectedGroups.isEmpty()) {
                            Text(
                                text = "Uwaga: brak wybranych grup i urządzeń — żaden klucz klienta nie otrzyma dostępu do tego profilu.",
                                style = MaterialTheme.typography.labelSmall,
                                color = AgentLbColors.WarningAmber,
                            )
                        }

                        OutlinedTextField(
                            value = search,
                            onValueChange = { search = it },
                            placeholder = { Text("Szukaj grupy lub urządzenia…") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )

                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            AccessListFilter.entries.forEach { f ->
                                FilterChip(
                                    selected = filter == f,
                                    onClick = { filter = f },
                                    label = { Text(f.label) },
                                )
                            }
                        }

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            TextButton(
                                onClick = {
                                    selectedClients = selectedClients + filteredClients
                                    selectedGroups = selectedGroups + filteredGroups.map { it.name }
                                },
                            ) { Text("Zaznacz widoczne") }
                            TextButton(
                                onClick = {
                                    selectedClients = emptySet()
                                    selectedGroups = emptySet()
                                },
                            ) { Text("Wyczyść") }
                        }

                        HorizontalDivider(color = AgentLbColors.Border)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = "Grupy klientów (${allGroups.size})",
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                            )
                            TextButton(onClick = {
                                onDismiss()
                                onOpenClientGroups()
                            }) {
                                Text("Zarządzaj")
                            }
                        }

                        if (filteredGroups.isEmpty()) {
                            Text(
                                text = if (allGroups.isEmpty()) "Brak zdefiniowanych grup klientów." else "Brak pasujących grup.",
                                style = MaterialTheme.typography.bodySmall,
                                color = AgentLbColors.TextMuted,
                            )
                        } else {
                            filteredGroups.forEach { group ->
                                val checked = group.name in selectedGroups
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable {
                                            selectedGroups = if (checked) selectedGroups - group.name else selectedGroups + group.name
                                        }
                                        .padding(vertical = 2.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Checkbox(
                                        checked = checked,
                                        onCheckedChange = { isChecked ->
                                            selectedGroups = if (isChecked) selectedGroups + group.name else selectedGroups - group.name
                                        },
                                    )
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(group.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                                        Text(
                                            text = if (group.clients.isEmpty()) "Brak przypisanych urządzeń" else group.clients.joinToString(", "),
                                            style = MaterialTheme.typography.labelSmall,
                                            color = AgentLbColors.TextMuted,
                                        )
                                    }
                                }
                            }
                        }

                        HorizontalDivider(color = AgentLbColors.Border)
                        Text(
                            text = "Urządzenia i aplikacje (${allClients.size})",
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                        )
                        if (filteredClients.isEmpty()) {
                            Text(
                                text = if (allClients.isEmpty()) "Brak nazwanych kluczy klientów na serwerze." else "Brak pasujących urządzeń.",
                                style = MaterialTheme.typography.bodySmall,
                                color = AgentLbColors.TextMuted,
                            )
                        } else {
                            filteredClients.forEach { clientName ->
                                val checked = clientName in selectedClients
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable {
                                            selectedClients = if (checked) selectedClients - clientName else selectedClients + clientName
                                        }
                                        .padding(vertical = 2.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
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
                    } else {
                        Text(
                            text = "Każde urządzenie i aplikacja z ważnym kluczem klienta może korzystać z tego profilu.",
                            style = MaterialTheme.typography.bodySmall,
                            color = AgentLbColors.TextMuted,
                        )
                        OutlinedButton(
                            onClick = {
                                onDismiss()
                                onOpenClientGroups()
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text("Zarządzaj grupami klientów")
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    if (saving) return@TextButton
                    saving = true
                    error = null
                    scope.launch {
                        try {
                            val res = api.updateAccountAccess(
                                config = config,
                                accountId = accountId,
                                allowedClients = if (restricted) selectedClients.sorted() else null,
                                allowedClientGroups = if (restricted) selectedGroups.sorted() else null,
                            )
                            if (!res.ok) throw IllegalStateException(res.error ?: "Nie udało się zapisać dostępu")
                            val msg = if (res.restricted) {
                                "Zapisano ograniczony dostęp dla ${account.name}"
                            } else {
                                "Odblokowano dostęp dla wszystkich: ${account.name}"
                            }
                            onSaved(msg)
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            error = e.message ?: "Błąd zapisu ustawień dostępu"
                            saving = false
                        }
                    }
                },
                enabled = !loading && !saving && accessData != null,
            ) {
                Text(if (saving) "Zapisywanie…" else "Zapisz")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !saving) {
                Text("Anuluj")
            }
        },
    )
}

@Composable
private fun AccessModeCard(
    title: String,
    subtitle: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Card(
        onClick = onClick,
        colors = CardDefaults.cardColors(
            containerColor = if (selected) AgentLbColors.SurfaceVariant else AgentLbColors.Surface,
        ),
        border = BorderStroke(
            width = if (selected) 1.5.dp else 1.dp,
            color = if (selected) AgentLbColors.AccentBlue else AgentLbColors.Border,
        ),
        modifier = modifier,
    ) {
        Column(
            modifier = Modifier.padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.Bold,
                color = if (selected) AgentLbColors.AccentBlue else AgentLbColors.TextPrimary,
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.labelSmall,
                color = AgentLbColors.TextMuted,
            )
        }
    }
}
