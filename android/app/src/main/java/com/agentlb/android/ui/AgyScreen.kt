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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgyAccount
import com.agentlb.android.core.AgyEvent
import com.agentlb.android.core.AgyQuotaWindow
import com.agentlb.android.core.FleetAlertEvaluator
import com.agentlb.android.core.agyQuotaWindows
import com.agentlb.android.ui.theme.AgentLbColors
import java.text.DateFormat
import java.util.Date

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun AgyScreen(
    state: AgentLbUiState,
    onRefresh: () -> Unit,
    onCheckPool: () -> Unit,
    onStartLogin: () -> Unit,
    onSubmitLogin: (code: String) -> Unit,
    onCancelLogin: () -> Unit,
    onTestAccount: (id: String, name: String) -> Unit,
    onTogglePin: (id: String, pinned: Boolean, name: String) -> Unit,
    onToggleEnabled: (id: String, enabled: Boolean, name: String) -> Unit,
    onClearQuota: (id: String, name: String) -> Unit,
    onClearHealth: (id: String, name: String) -> Unit,
    onOpenInspector: (accountId: String, name: String) -> Unit,
) {
    val context = LocalContext.current
    var query by rememberSaveable { mutableStateOf("") }
    var onlyProblems by rememberSaveable { mutableStateOf(false) }

    val agy = state.agy
    val accounts = agy?.accounts.orEmpty().filter { acc ->
        val matchesQuery = query.isBlank() ||
            acc.displayName.contains(query, ignoreCase = true) ||
            acc.email.contains(query, ignoreCase = true)
        matchesQuery && (!onlyProblems || (acc.enabled && acc.isRestricted))
    }
    val poolBusy = "agy:pool" in state.busyKeys
    val events = agy?.events.orEmpty()
    val eventsByAccount = remember(events) {
        events.asReversed().groupBy { it.accountId }.mapValues { (_, accountEvents) ->
            accountEvents.sortedByDescending { it.at }.take(5)
        }
    }

    state.agyLoginSession?.let { session ->
        var authCode by remember(session.loginId) { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = onCancelLogin,
            title = { Text("Zaloguj konto Google (AGY)") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text = "1. Otwórz stronę logowania Google w przeglądarce.\n2. Po zatwierdzeniu skopiuj kod autoryzacyjny (ważny ok. 60 s) i wklej go poniżej.",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                    OutlinedButton(
                        onClick = {
                            if (AgentLbApiClient.isSafeGoogleOAuthUrl(session.url)) {
                                runCatching {
                                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(session.url)))
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Otwórz stronę logowania Google")
                    }
                    OutlinedTextField(
                        value = authCode,
                        onValueChange = { authCode = it },
                        label = { Text("Kod autoryzacyjny") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(
                    onClick = { onSubmitLogin(authCode) },
                    enabled = !state.isAgyLoginBusy && authCode.isNotBlank(),
                ) {
                    Text("Zatwierdź")
                }
            },
            dismissButton = {
                TextButton(onClick = onCancelLogin) {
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
                        Text(
                            text = "Pula AGY (Google Gemini)",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = if (agy?.enabled == false) {
                                "AGY wyłączone w konfiguracji serwera"
                            } else {
                                "Konta: ${agy?.accounts?.size ?: 0} · Modele: ${agy?.models?.size ?: 0}"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = AgentLbColors.TextMuted,
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Button(
                                onClick = onCheckPool,
                                enabled = agy?.enabled != false && !poolBusy,
                            ) {
                                if (poolBusy) {
                                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                                } else {
                                    Text("Sprawdź pulę")
                                }
                            }
                            OutlinedButton(
                                onClick = onStartLogin,
                                enabled = agy?.enabled != false && !state.isAgyLoginBusy,
                            ) {
                                if (state.isAgyLoginBusy) {
                                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                                } else {
                                    Text("Zaloguj Google")
                                }
                            }
                        }
                    }
                }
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
                        placeholder = { Text("Szukaj konta Google…") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    FilterChip(
                        selected = onlyProblems,
                        onClick = { onlyProblems = !onlyProblems },
                        label = { Text("Błędy") },
                    )
                }
            }

            if (accounts.isEmpty()) {
                item {
                    Text(
                        text = if (onlyProblems || query.isNotBlank()) "Brak pasujących kont AGY." else "Brak kont AGY na serwerze.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = AgentLbColors.TextMuted,
                    )
                }
            } else {
                items(accounts, key = { it.id }) { account ->
                    AgyAccountCard(
                        account = account,
                        recentEvents = eventsByAccount[account.id].orEmpty(),
                        queued = agy?.queue?.firstOrNull { it.accountId == account.id }?.queued ?: 0,
                        isBusy = "agy:${account.id}" in state.busyKeys,
                        onTest = { onTestAccount(account.id, account.displayName) },
                        onTogglePin = { onTogglePin(account.id, account.pinned, account.displayName) },
                        onToggleEnabled = { onToggleEnabled(account.id, account.enabled, account.displayName) },
                        onClearQuota = { onClearQuota(account.id, account.displayName) },
                        onClearHealth = { onClearHealth(account.id, account.displayName) },
                        onOpenInspector = { onOpenInspector(account.id, account.displayName) },
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AgyAccountCard(
    account: AgyAccount,
    recentEvents: List<AgyEvent>,
    queued: Int,
    isBusy: Boolean,
    onTest: () -> Unit,
    onTogglePin: () -> Unit,
    onToggleEnabled: () -> Unit,
    onClearQuota: () -> Unit,
    onClearHealth: () -> Unit,
    onOpenInspector: () -> Unit,
) {
    val now = System.currentTimeMillis()
    val quotaSpent = account.quotaUntil != null && account.quotaUntil > now
    val borderColor = when {
        !account.enabled -> AgentLbColors.Border
        account.isRestricted -> AgentLbColors.ErrorRed
        quotaSpent -> AgentLbColors.WarningAmber
        account.pinned -> AgentLbColors.AccentBlue
        else -> AgentLbColors.HealthyGreen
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
                        text = account.displayName,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.Bold,
                    )
                    val tier = account.subscription?.name ?: "Plan nieznany"
                    val stats = account.stats
                    val totalTokens = (stats?.inputTokens ?: 0) + (stats?.outputTokens ?: 0)
                    Text(
                        text = buildList {
                            add(tier)
                            add("${stats?.requests ?: 0} zap.")
                            if (totalTokens > 0) add("$totalTokens tok.")
                            if (account.busy > 0) add("${account.busy} w toku")
                            if (queued > 0) add("$queued w kolejce")
                        }.joinToString(" · "),
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
                if (isBusy) {
                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                } else {
                    StatusPill(
                        text = when {
                            !account.enabled -> "Wyłączone"
                            account.isRestricted -> "Błąd"
                            quotaSpent -> "Limit"
                            account.pinned -> "Przypięte"
                            else -> "SPRAWNE"
                        },
                        color = when {
                            !account.enabled -> AgentLbColors.TextMuted
                            account.isRestricted -> AgentLbColors.ErrorRed
                            quotaSpent -> AgentLbColors.WarningAmber
                            account.pinned -> AgentLbColors.AccentBlue
                            else -> AgentLbColors.HealthyGreen
                        },
                    )
                }
            }

            if (account.isRestricted) {
                val diagLabel = FleetAlertEvaluator.agyStatusLabel(account.effectiveDiagStatus)
                val healthLabel = account.health?.reason?.let { "health: $it" }
                val message = listOfNotNull(
                    diagLabel.takeIf { account.effectiveDiagStatus in AgyAccount.RESTRICTED_AGY_STATUSES },
                    healthLabel,
                ).joinToString(" · ").ifBlank { "Konto wymaga sprawdzenia" }
                Text(
                    text = message,
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.ErrorRed,
                )
            }

            val failedStages = account.diagnostics?.checks.orEmpty()
                .filterValues { !it.status.isNullOrBlank() && it.status != "available" }
            failedStages.forEach { (stage, check) ->
                val stageName = when (stage) {
                    "oauth" -> "OAuth"
                    "metadata" -> "Plan/uprawnienia Google"
                    "models" -> "Lista modeli"
                    "quotaSummary" -> "Podsumowanie limitów"
                    else -> stage
                }
                val httpPart = check.httpStatus?.let { " (HTTP $it)" }.orEmpty()
                Text(
                    text = "$stageName: ${FleetAlertEvaluator.agyStatusLabel(check.status)}$httpPart",
                    style = MaterialTheme.typography.labelSmall,
                    color = AgentLbColors.TextMuted,
                )
            }

            if (account.enabled && !account.isRestricted) {
                val windows = agyQuotaWindows(account, now)
                if (windows.isEmpty()) {
                    Text(
                        text = "Brak pomiaru limitów",
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
                windows.forEach { window -> AgyQuotaRow(window, now) }
            }

            if (account.usedBy.isNotEmpty()) {
                Text(
                    text = "Używane przez: ${account.usedBy.joinToString(", ")}",
                    style = MaterialTheme.typography.labelSmall,
                    color = AgentLbColors.AccentBlue,
                )
            }

            AccountAttribution(
                byClient = account.stats?.byClient.orEmpty(),
                byModel = account.stats?.byModel.orEmpty(),
                burnRate = account.burnRate,
                activeLeases = account.activeLeases,
            )
            AgyRecentEvents(recentEvents)

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                OutlinedButton(onClick = onTest, enabled = !isBusy) {
                    Text("Test")
                }
                OutlinedButton(onClick = onOpenInspector) {
                    Text("Inspektor")
                }
                AssistChip(
                    onClick = onTogglePin,
                    enabled = !isBusy,
                    label = { Text(if (account.pinned) "Odepnij" else "Przypnij") },
                )
                AssistChip(
                    onClick = onToggleEnabled,
                    enabled = !isBusy,
                    label = { Text(if (account.enabled) "Wyłącz" else "Włącz") },
                )
                if (quotaSpent) {
                    AssistChip(onClick = onClearQuota, enabled = !isBusy, label = { Text("Wyczyść limit") })
                }
                if (account.health != null) {
                    AssistChip(onClick = onClearHealth, enabled = !isBusy, label = { Text("Wyczyść błąd") })
                }
            }
        }
    }
}

@Composable
private fun AgyQuotaRow(window: AgyQuotaWindow, now: Long) {
    val usedFraction = (1.0 - window.remaining).toFloat()
    val details = buildList {
        window.resetAt?.let { reset ->
            val date = formatAgyDateTime(reset)
            add(if (reset > now) "Reset $date" else "Termin resetu minął ($date)")
        }
        window.observedAt?.let { observed ->
            val minutes = ((now - observed) / 60_000).coerceAtLeast(0)
            val age = when {
                minutes == 0L -> "przed chwilą"
                minutes < 60 -> "$minutes min temu"
                minutes < 24 * 60 -> "${minutes / 60} godz. temu"
                else -> "${minutes / (24 * 60)} d temu"
            }
            add("Odczyt $age")
        }
        if (window.stale) add("Dane mogą być nieaktualne")
    }
    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
        QuotaBarRow("${window.label} · zużycie", usedFraction)
        if (details.isNotEmpty()) {
            Text(
                text = details.joinToString(" · "),
                style = MaterialTheme.typography.labelSmall,
                color = if (window.stale) AgentLbColors.WarningAmber else AgentLbColors.TextMuted,
            )
        }
    }
}

@Composable
private fun AgyRecentEvents(events: List<AgyEvent>) {
    if (events.isEmpty()) return
    var expanded by rememberSaveable { mutableStateOf(false) }
    TextButton(
        onClick = { expanded = !expanded },
        modifier = Modifier.semantics { stateDescription = if (expanded) "Rozwinięte" else "Zwinięte" },
    ) {
        Text(if (expanded) "Zwiń ostatnie zdarzenia" else "Ostatnie zdarzenia (${events.size})")
    }
    if (expanded) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            events.forEach { event -> AgyEventRow(event) }
        }
    }
}

@Composable
private fun AgyEventRow(event: AgyEvent) {
    val statusText = when (event.outcome) {
        "success" -> "OK"
        "test_failed" -> "Test nieudany"
        "transport" -> "Błąd połączenia"
        "error" -> "Błąd"
        else -> event.outcome?.takeIf { it.isNotBlank() }
    }
    val identity = listOfNotNull(event.client, event.model).filter { it.isNotBlank() }.joinToString(" · ")
    val timings = buildList {
        if (event.at > 0) add(DateFormat.getTimeInstance(DateFormat.MEDIUM).format(Date(event.at)))
        statusText?.let { add(it) }
        event.status?.let { add("HTTP $it") }
        event.durationMs?.let { add("$it ms") }
        val tokens = event.inputTokens + event.outputTokens
        if (tokens > 0) add("$tokens tok.")
        event.retryAt?.takeIf { it > event.at }?.let { add("Ponowna próba od ${formatAgyDateTime(it)}") }
    }.joinToString(" · ")
    val source = listOfNotNull(
        event.host,
        event.ip,
        event.processName,
        event.pid?.let { "PID $it" },
        event.source,
        event.userAgent,
    ).filter { it.isNotBlank() }.distinct().joinToString(" · ")

    Column {
        if (identity.isNotEmpty()) {
            Text(identity, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
        }
        if (timings.isNotEmpty()) {
            Text(timings, style = MaterialTheme.typography.labelSmall, color = AgentLbColors.TextMuted)
        }
        event.summary?.takeIf { it.isNotBlank() }?.let {
            Text(it, style = MaterialTheme.typography.labelSmall, color = AgentLbColors.TextMuted)
        }
        if (source.isNotEmpty()) {
            Text(
                text = source,
                style = MaterialTheme.typography.labelSmall,
                color = AgentLbColors.TextMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

private fun formatAgyDateTime(at: Long): String =
    DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(at))
