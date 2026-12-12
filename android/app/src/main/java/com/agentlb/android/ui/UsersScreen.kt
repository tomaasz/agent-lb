package com.agentlb.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgentLbApiException
import com.agentlb.android.core.ManagedUser
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.UserAuditEvent
import com.agentlb.android.core.UserRole
import com.agentlb.android.core.createUser
import com.agentlb.android.core.deleteUser
import com.agentlb.android.core.fetchStationNames
import com.agentlb.android.core.fetchUserAudit
import com.agentlb.android.core.fetchUsers
import com.agentlb.android.core.resetUserPassword
import com.agentlb.android.core.revokeUserSessions
import com.agentlb.android.core.updateUser
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.text.NumberFormat
import java.util.Date

private enum class UserAction(val label: String) {
    EDIT("Edytuj"),
    PASSWORD("Zmień hasło"),
    REVOKE("Wyloguj ze wszystkich sesji"),
    DELETE("Usuń"),
}

@Composable
internal fun UsersScreen(config: ServerConfig, api: AgentLbApiClient, onBack: () -> Unit) {
    key(config.activeProfile, api) {
        UsersAdminContent(config, api, onBack)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun UsersAdminContent(config: ServerConfig, api: AgentLbApiClient, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    var users by remember { mutableStateOf<List<ManagedUser>?>(null) }
    var audit by remember { mutableStateOf<List<UserAuditEvent>?>(null) }
    var usersError by remember { mutableStateOf<String?>(null) }
    var auditError by remember { mutableStateOf<String?>(null) }
    var actionError by remember { mutableStateOf<String?>(null) }
    var confirmation by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var showingAudit by remember { mutableStateOf(false) }
    var creating by remember { mutableStateOf(false) }
    var selectedAction by remember { mutableStateOf<Pair<ManagedUser, UserAction>?>(null) }

    suspend fun reload() {
        usersError = null
        auditError = null
        try {
            users = api.fetchUsers(config)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            usersError = usersErrorText(error, "Nie udało się pobrać użytkowników.")
            if (error is AgentLbApiException && error.httpStatus in listOf(401, 403)) {
                users = null
                audit = null
                auditError = usersError
                return
            }
        }
        try {
            audit = api.fetchUserAudit(config)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            auditError = usersErrorText(error, "Nie udało się pobrać historii.")
        }
    }

    fun runAction(
        success: String? = null,
        failure: String = "Nie udało się zapisać zmiany.",
        action: suspend () -> Unit = {},
    ) {
        if (busy) return
        busy = true
        confirmation = null
        actionError = null
        scope.launch {
            try {
                action()
                confirmation = success
                reload()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                actionError = usersErrorText(error, failure)
            } finally {
                busy = false
            }
        }
    }

    LaunchedEffect(Unit) { runAction() }

    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "Wróć")
            }
            Text("Użytkownicy", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
            IconButton(onClick = { runAction() }, enabled = !busy) {
                Icon(Icons.Rounded.Refresh, contentDescription = "Odśwież użytkowników i historię")
            }
        }
        FlowRow(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            FilterChip(selected = !showingAudit, onClick = { showingAudit = false }, label = { Text("Konta") })
            FilterChip(selected = showingAudit, onClick = { showingAudit = true }, label = { Text("Historia") })
            if (!showingAudit) {
                Button(onClick = { creating = true }, enabled = users != null && !busy) {
                    Text("Dodaj użytkownika")
                }
            }
        }
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        val error = actionError ?: if (showingAudit) auditError else usersError
        (error ?: confirmation)?.let { message ->
            Text(
                text = message,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite },
                color = if (error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
            )
        }

        key(showingAudit) {
            LazyColumn(
                modifier = Modifier.weight(1f),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (showingAudit) {
                    if (audit?.isEmpty() == true) item { Text("Historia jest pusta.") }
                    items(audit.orEmpty()) { event -> UserAuditRow(event) }
                } else {
                    if (users?.isEmpty() == true) item { Text("Brak użytkowników.") }
                    items(users.orEmpty(), key = { it.username }) { user ->
                        UserCard(user, enabled = !busy && usersError == null) { action ->
                            selectedAction = user to action
                        }
                    }
                }
            }
        }
    }

    if (creating) {
        UserFormDialog(
            user = null,
            fetchStations = { api.fetchStationNames(config) },
            onDismiss = { creating = false },
        ) { username, password, role, station, _ ->
            creating = false
            runAction(
                success = "Dodano użytkownika.",
                failure = "Nie udało się dodać użytkownika. Sprawdź, czy login jest wolny, a stacja istnieje.",
            ) {
                api.createUser(config, username, password, role, station.ifEmpty { null })
            }
        }
    }
    selectedAction?.let { (user, action) ->
        val dismiss = { selectedAction = null }
        when (action) {
            UserAction.EDIT -> UserFormDialog(
                user = user,
                fetchStations = { api.fetchStationNames(config) },
                onDismiss = dismiss,
            ) { _, _, role, station, disabled ->
                dismiss()
                runAction(
                    success = "Zapisano zmiany.",
                    failure = "Nie udało się zapisać zmian. Sprawdź nazwę stacji i uprawnienia.",
                ) {
                    api.updateUser(
                        config = config,
                        username = user.username,
                        role = role.takeIf { it != user.role },
                        clientName = station.takeIf { it != user.clientName.orEmpty() },
                        disabled = disabled.takeIf { it != user.disabled },
                    )
                }
            }
            UserAction.PASSWORD -> ChangeUserPasswordDialog(user, dismiss) { password ->
                dismiss()
                runAction("Zmieniono hasło.", "Nie udało się zmienić hasła.") {
                    api.resetUserPassword(config, user.username, password)
                }
            }
            UserAction.REVOKE -> ConfirmUserAction(
                title = "Wylogować użytkownika?",
                message = "${user.username} będzie musiał zalogować się ponownie.",
                label = "Wyloguj",
                onDismiss = dismiss,
            ) {
                dismiss()
                runAction("Zakończono sesje użytkownika.", "Nie udało się zakończyć sesji.") {
                    api.revokeUserSessions(config, user.username)
                }
            }
            UserAction.DELETE -> ConfirmUserAction(
                title = "Usunąć użytkownika?",
                message = "Konto ${user.username} zostanie trwale usunięte.",
                label = "Usuń",
                onDismiss = dismiss,
            ) {
                dismiss()
                runAction("Usunięto użytkownika.", "Nie udało się usunąć użytkownika.") {
                    api.deleteUser(config, user.username)
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun UserCard(user: ManagedUser, enabled: Boolean, onAction: (UserAction) -> Unit) {
    var showingDays by remember { mutableStateOf(false) }
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(user.username, style = MaterialTheme.typography.titleMedium)
            Text(
                "${user.role.label} · ${if (user.disabled) "Konto wyłączone" else "Konto aktywne"}",
                style = MaterialTheme.typography.bodyMedium,
            )
            Text(user.clientName?.let { "Stacja · $it" } ?: "Bez przypisanej stacji")
            Text("Logowania · ${formatCount(user.loginCount)}")
            Text(user.lastLoginAt?.let { "Ostatnie logowanie · ${formatUserTime(it)}" } ?: "Brak logowań")

            user.tokenUsage?.let { usage ->
                Text(
                    "Łącznie · ${formatCount(usage.totalTokens)} tokenów · ${formatCount(usage.requests)} żądań",
                    style = MaterialTheme.typography.bodySmall,
                )
                if (usage.totalCostUsd > 0) {
                    val cost = NumberFormat.getNumberInstance().apply { maximumFractionDigits = 4 }
                    Text("Koszt łączny · ${cost.format(usage.totalCostUsd)} USD", style = MaterialTheme.typography.bodySmall)
                }
                Text(
                    "Ostatnie 7 dni · ${formatCount(usage.last7dTokens)} tokenów · ${formatCount(usage.last7dRequests)} żądań",
                    style = MaterialTheme.typography.bodySmall,
                )
                if (usage.daily7d.isNotEmpty()) {
                    TextButton(onClick = { showingDays = !showingDays }) {
                        Text(if (showingDays) "Ukryj podział na dni" else "Pokaż podział na dni")
                    }
                    if (showingDays) {
                        usage.daily7d.forEach { day ->
                            Text(
                                "${day.date} · ${formatCount(day.tokens)} tokenów · ${formatCount(day.requests)} żądań",
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                UserAction.entries.forEach { action ->
                    TextButton(onClick = { onAction(action) }, enabled = enabled) { Text(action.label) }
                }
            }
        }
    }
}

@Composable
private fun UserAuditRow(event: UserAuditEvent) {
    val label = when (event.action) {
        "user.login" -> "Logowanie"
        "user.create" -> "Utworzenie konta"
        "user.update" -> "Zmiana konta"
        "user.revoke_sessions" -> "Zakończenie sesji"
        "user.delete" -> "Usunięcie konta"
        else -> event.action
    }
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text("$label · ${event.target}", style = MaterialTheme.typography.titleSmall)
            Text("${formatUserTime(event.timestamp)} · ${event.actor}", style = MaterialTheme.typography.bodySmall)
            event.details?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun UserFormDialog(
    user: ManagedUser?,
    fetchStations: suspend () -> List<String>,
    onDismiss: () -> Unit,
    onSubmit: (String, String, UserRole, String, Boolean) -> Unit,
) {
    var username by remember { mutableStateOf(user?.username.orEmpty()) }
    var password by remember { mutableStateOf("") }
    var role by remember { mutableStateOf(user?.role ?: UserRole.VIEWER) }
    var station by remember { mutableStateOf(user?.clientName.orEmpty()) }
    var disabled by remember { mutableStateOf(user?.disabled ?: false) }
    var stations by remember { mutableStateOf<List<String>?>(null) }
    var stationLoadFailed by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        try {
            stations = fetchStations()
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            stationLoadFailed = true
        }
    }
    val login = username.trim()
    val stationName = station.trim()
    val canSubmit = if (user == null) {
        validUsername.matches(login) && validUserPassword(password)
    } else {
        role != user.role || stationName != user.clientName.orEmpty() || disabled != user.disabled
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (user == null) "Dodaj użytkownika" else "Edytuj konto ${user.username}") },
        text = {
            Column(
                Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (user == null) {
                    OutlinedTextField(
                        value = username,
                        onValueChange = { username = it },
                        label = { Text("Login") },
                        supportingText = { Text("2–48 znaków · litery, cyfry, kropka, podkreślenie i myślnik") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    UserPasswordField(password, onChange = { password = it })
                }

                Text("Rola", style = MaterialTheme.typography.labelLarge)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    UserRole.entries.forEach { candidate ->
                        FilterChip(
                            selected = candidate == role,
                            onClick = { role = candidate },
                            label = { Text(candidate.label) },
                        )
                    }
                }
                if (stationLoadFailed) {
                    OutlinedTextField(
                        value = station,
                        onValueChange = { station = it },
                        label = { Text("Nazwa stacji (opcjonalnie)") },
                        supportingText = { Text("Nie udało się pobrać listy. Możesz wpisać nazwę istniejącej stacji.") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                } else {
                    val stationOptions = (listOf("", user?.clientName.orEmpty()) + stations.orEmpty()).distinct()
                    SelectionMenu(
                        label = "Powiązana stacja",
                        selected = station,
                        options = stationOptions,
                        optionLabel = { it.ifBlank { "Brak" } },
                        onSelect = { station = it },
                        enabled = stations != null && stationOptions.size > 1,
                        supportingText = when {
                            stations == null -> "Pobieranie listy stacji…"
                            stationOptions.size == 1 -> "Brak stacji na serwerze."
                            else -> null
                        },
                    )
                }
                if (user != null) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Switch(checked = !disabled, onCheckedChange = { disabled = !it },
                            modifier = Modifier.semantics { contentDescription = "Konto aktywne" })
                        Text("Konto aktywne")
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    val submittedPassword = password
                    password = ""
                    onSubmit(login, submittedPassword, role, stationName, disabled)
                },
                enabled = canSubmit && stationName.length <= 100,
            ) { Text("Zapisz") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Anuluj") } },
    )
}

@Composable
private fun ChangeUserPasswordDialog(user: ManagedUser, onDismiss: () -> Unit, onSubmit: (String) -> Unit) {
    var password by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Zmień hasło konta ${user.username}") },
        text = { UserPasswordField(password, onChange = { password = it }) },
        confirmButton = {
            TextButton(
                onClick = {
                    val submittedPassword = password
                    password = ""
                    onSubmit(submittedPassword)
                },
                enabled = validUserPassword(password),
            ) { Text("Zmień hasło") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Anuluj") } },
    )
}

@Composable
private fun UserPasswordField(password: String, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = password,
        onValueChange = onChange,
        label = { Text("Nowe hasło") },
        supportingText = { Text("Co najmniej 12 znaków, maksymalnie 72 bajty.") },
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
        singleLine = true,
        modifier = Modifier.fillMaxWidth(),
    )
}

@Composable
private fun ConfirmUserAction(title: String, message: String, label: String, onDismiss: () -> Unit, onConfirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { Text(message) },
        confirmButton = { TextButton(onClick = onConfirm) { Text(label) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Anuluj") } },
    )
}

private val UserRole.label: String
    get() = when (this) {
        UserRole.ADMIN -> "Administrator"
        UserRole.OPERATOR -> "Operator"
        UserRole.VIEWER -> "Podgląd"
    }

private val validUsername = Regex("[a-zA-Z0-9._-]{2,48}")

private fun validUserPassword(password: String): Boolean =
    password.length >= 12 && password.encodeToByteArray().size <= 72

private fun usersErrorText(error: Exception, fallback: String): String =
    when ((error as? AgentLbApiException)?.httpStatus) {
        401, 403 -> "Do zarządzania użytkownikami potrzebujesz klucza administratora."
        else -> fallback
    }

private fun formatCount(count: Long): String = NumberFormat.getIntegerInstance().format(count)

private fun formatUserTime(timestamp: Long): String =
    DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(timestamp))
