package com.agentlb.android.ui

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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AlertSeverity
import com.agentlb.android.core.InspectorAccountFilter
import com.agentlb.android.core.InspectorEvent
import com.agentlb.android.core.ServerAlertRule
import com.agentlb.android.ui.theme.AgentLbColors
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private enum class InspectorQuickFilter(val label: String) {
    ALL("Wszystkie"),
    ERRORS("Błędy"),
    FAILOVER("Failover"),
    CLAUDE("Claude"),
    CODEX("Codex"),
    GROK("Grok"),
    BYOK("BYOK"),
    AGY("AGY"),
    MUSE("Muse"),
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun InspectorScreen(
    state: AgentLbUiState,
    onSelectAccount: (InspectorAccountFilter?) -> Unit,
    onRefresh: () -> Unit,
) {
    var activeFilterName by rememberSaveable { mutableStateOf(InspectorQuickFilter.ALL.name) }
    val activeFilter = remember(activeFilterName) {
        InspectorQuickFilter.entries.firstOrNull { it.name == activeFilterName } ?: InspectorQuickFilter.ALL
    }
    var searchQuery by rememberSaveable { mutableStateOf("") }
    var expandedEventId by rememberSaveable { mutableStateOf<Long?>(null) }

    val selectedAccount = state.inspectorAccountFilter
    val accountOptions = remember(state.status, state.agy, state.muse, selectedAccount) {
        val pool = state.status?.accounts.orEmpty().filter { it.stableId.isNotBlank() }.map {
            InspectorAccountFilter(it.id.orEmpty(), it.name, it.provider)
        }
        val agy = state.agy?.accounts.orEmpty().filter { it.id.isNotBlank() }.map {
            InspectorAccountFilter(it.id, it.displayName, "agy")
        }
        val muse = state.muse?.accounts.orEmpty().filter { it.name.isNotBlank() }.map {
            InspectorAccountFilter(it.name, it.name, "muse")
        }
        (listOf(null) + pool + agy + muse + listOf(selectedAccount)).distinct()
    }

    val firingRules = remember(state.serverAlerts) {
        state.serverAlerts?.alerts.orEmpty().filter { it.firing }
    }
    val allEvents = state.inspectorEvents
    val filteredEvents = remember(allEvents, activeFilter, searchQuery) {
        val needle = searchQuery.trim()
        allEvents.filter { ev ->
            val matchesChip = when (activeFilter) {
                InspectorQuickFilter.ALL -> true
                InspectorQuickFilter.ERRORS -> ev.isError
                InspectorQuickFilter.FAILOVER -> ev.hasFailover
                InspectorQuickFilter.CLAUDE -> ev.provider.equals("anthropic", ignoreCase = true)
                InspectorQuickFilter.CODEX -> ev.provider.equals("codex", ignoreCase = true)
                InspectorQuickFilter.GROK -> ev.provider.equals("grok", ignoreCase = true)
                InspectorQuickFilter.BYOK -> ev.provider.equals("byok", ignoreCase = true)
                InspectorQuickFilter.AGY -> ev.provider.equals("agy", ignoreCase = true)
                InspectorQuickFilter.MUSE -> ev.provider.equals("muse", ignoreCase = true)
            }
            val matchesQuery = needle.isEmpty() ||
                ev.displayModel.contains(needle, ignoreCase = true) ||
                (ev.account?.contains(needle, ignoreCase = true) == true) ||
                (ev.client?.contains(needle, ignoreCase = true) == true) ||
                (ev.failoverReason?.contains(needle, ignoreCase = true) == true) ||
                ev.path.contains(needle, ignoreCase = true)
            matchesChip && matchesQuery
        }
    }

    val errorCount = remember(allEvents) { allEvents.count { it.isError } }
    val failoverCount = remember(allEvents) { allEvents.count { it.hasFailover } }

    PullToRefreshBox(
        isRefreshing = state.isInspectorLoading,
        onRefresh = onRefresh,
        modifier = Modifier.fillMaxSize(),
    ) {
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!state.inspectorError.isNullOrBlank()) {
                item {
                    Card(
                        colors = CardDefaults.cardColors(containerColor = Color(0xFF3B1214)),
                        border = BorderStroke(1.dp, AgentLbColors.ErrorRed),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = state.inspectorError,
                            color = AgentLbColors.ErrorRed,
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.padding(12.dp),
                        )
                    }
                }
            }

            if (firingRules.isNotEmpty()) {
                item {
                    ServerAlertsSummaryCard(rules = firingRules)
                }
            }

            item {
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
                                text = "Inspektor żądań na żywo",
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                            )
                            StatusPill(
                                text = "${allEvents.size}/${state.inspectorTotalBuffered} w buforze",
                                color = AgentLbColors.AccentBlue,
                            )
                        }
                        Text(
                            text = "Błędy: $errorCount · Failover: $failoverCount · Aktywne alerty serwera: ${firingRules.size}",
                            style = MaterialTheme.typography.bodySmall,
                            color = AgentLbColors.TextMuted,
                        )
                        SelectionMenu(
                            label = "Konto",
                            selected = selectedAccount,
                            options = accountOptions,
                            optionLabel = { filter ->
                                if (filter == null) "Wszystkie konta"
                                else {
                                    val providerLabel = when (filter.provider) {
                                        "anthropic" -> "Claude"
                                        "codex" -> "Codex"
                                        "grok" -> "Grok"
                                        "agy" -> "AGY"
                                        "muse" -> "Muse"
                                        else -> filter.provider
                                    }
                                    "$providerLabel · ${filter.name.ifBlank { filter.id }}"
                                }
                            },
                            onSelect = onSelectAccount,
                            enabled = accountOptions.size > 1,
                        )
                        OutlinedTextField(
                            value = searchQuery,
                            onValueChange = { searchQuery = it },
                            placeholder = { Text("Filtruj model, konto, klienta…") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            InspectorQuickFilter.entries.forEach { filter ->
                                FilterChip(
                                    selected = activeFilter == filter,
                                    onClick = { activeFilterName = filter.name },
                                    label = { Text(filter.label) },
                                )
                            }
                        }
                    }
                }
            }

            if (filteredEvents.isEmpty() && !state.isInspectorLoading) {
                item {
                    Card(
                        colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
                        border = BorderStroke(1.dp, AgentLbColors.Border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = if (allEvents.isEmpty()) {
                                "Brak zarejestrowanych żądań w buforze inspektora. Pociągnij w dół, aby odświeżyć."
                            } else {
                                "Brak żądań pasujących do wybranych filtrów."
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = AgentLbColors.TextMuted,
                            modifier = Modifier.padding(16.dp),
                        )
                    }
                }
            } else {
                itemsIndexed(
                    items = filteredEvents,
                    key = { idx, event -> "${event.id}:${event.ts}:$idx" },
                ) { _, event ->
                    val expanded = expandedEventId == event.id
                    InspectorEventCard(
                        event = event,
                        expanded = expanded,
                        onToggleExpand = {
                            expandedEventId = if (expanded) null else event.id
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun ServerAlertsSummaryCard(rules: List<ServerAlertRule>) {
    val hasCritical = rules.any { it.severity.equals("critical", ignoreCase = true) }
    val borderColor = if (hasCritical) AgentLbColors.ErrorRed else AgentLbColors.WarningAmber
    Card(
        colors = CardDefaults.cardColors(containerColor = AgentLbColors.SurfaceVariant),
        border = BorderStroke(1.dp, borderColor),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "Aktywne alerty AlertEngine",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Bold,
                    color = borderColor,
                )
                StatusPill(
                    text = "${rules.size} aktyw.",
                    color = borderColor,
                )
            }
            rules.forEach { rule ->
                val severity = if (rule.severity.equals("critical", ignoreCase = true)) {
                    AlertSeverity.CRITICAL
                } else {
                    AlertSeverity.WARNING
                }
                val accent = if (severity == AlertSeverity.CRITICAL) AgentLbColors.ErrorRed else AgentLbColors.WarningAmber
                Text(
                    text = "• ${rule.summary.ifBlank { rule.stableRuleId }}",
                    style = MaterialTheme.typography.bodySmall,
                    color = accent,
                )
            }
        }
    }
}

@Composable
private fun InspectorEventCard(
    event: InspectorEvent,
    expanded: Boolean,
    onToggleExpand: () -> Unit,
) {
    val statusColor = when {
        event.status in 200..299 -> AgentLbColors.HealthyGreen
        event.status in 400..499 -> AgentLbColors.WarningAmber
        else -> AgentLbColors.ErrorRed
    }
    val providerColor = when (event.provider.lowercase()) {
        "anthropic" -> AgentLbColors.PurpleClaude
        "codex" -> AgentLbColors.HealthyGreen
        "agy", "grok" -> AgentLbColors.AccentBlue
        "muse" -> AgentLbColors.WarningAmber
        else -> AgentLbColors.TextMuted
    }
    val borderColor = when {
        event.isError -> AgentLbColors.ErrorRed
        event.hasFailover -> AgentLbColors.WarningAmber
        else -> AgentLbColors.Border
    }
    val timeLabel = remember(event.ts) { formatInspectorTime(event.ts) }

    Card(
        onClick = onToggleExpand,
        colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
        border = BorderStroke(1.dp, borderColor),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    StatusPill(
                        text = if (event.status > 0) "HTTP ${event.status}" else "ERR",
                        color = statusColor,
                    )
                    StatusPill(
                        text = event.provider.uppercase(),
                        color = providerColor,
                    )
                    if (event.hasFailover) {
                        StatusPill(
                            text = "FAILOVER ×${event.failoverCount.coerceAtLeast(1)}",
                            color = AgentLbColors.WarningAmber,
                        )
                    }
                }
                Text(
                    text = timeLabel,
                    style = MaterialTheme.typography.labelSmall,
                    color = AgentLbColors.TextMuted,
                )
            }

            Text(
                text = event.displayModel,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.Bold,
            )

            val metaParts = buildList {
                if (!event.account.isNullOrBlank()) add("Konto: ${event.account}")
                if (!event.client.isNullOrBlank()) add("Klient: ${event.client}")
            }
            if (metaParts.isNotEmpty()) {
                Text(
                    text = metaParts.joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.TextMuted,
                )
            }

            val perfParts = buildList {
                if (event.ttftMs != null) add("TTFT ${event.ttftMs} ms")
                add("Czas ${event.durationMs} ms")
                if (event.totalTokens > 0L) add("${event.totalTokens} tok.")
            }
            Text(
                text = perfParts.joinToString(" · "),
                style = MaterialTheme.typography.labelSmall,
                color = AgentLbColors.AccentBlue,
            )

            if (!event.failoverReason.isNullOrBlank()) {
                Text(
                    text = "Powód failover: ${event.failoverReason}",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.WarningAmber,
                )
            }

            if (expanded) {
                HorizontalDivider(color = AgentLbColors.Border)
                Text(
                    text = "${event.method} ${event.path}",
                    style = MaterialTheme.typography.labelSmall,
                    color = AgentLbColors.TextMuted,
                )
                if (!event.routingReason.isNullOrBlank()) {
                    Text(
                        text = "Routing: ${event.routingReason}",
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
                if (event.totalTokens > 0L || event.cacheReadTokens > 0L) {
                    Text(
                        text = "Tokeny: in=${event.inputTokens} · out=${event.outputTokens} · cacheRead=${event.cacheReadTokens}",
                        style = MaterialTheme.typography.labelSmall,
                        color = AgentLbColors.TextMuted,
                    )
                }
                if (event.attempts.isNotEmpty()) {
                    Text(
                        text = "Łańcuch prób (${event.attempts.size}):",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                    event.attempts.forEachIndexed { idx, attempt ->
                        val parts = buildList {
                            add("#${idx + 1}")
                            add(attempt.account ?: "—")
                            if (attempt.status != null) add("HTTP ${attempt.status}")
                            if (!attempt.reason.isNullOrBlank()) add(attempt.reason)
                            if (attempt.durationMs != null) add("${attempt.durationMs} ms")
                        }
                        Text(
                            text = parts.joinToString(" · "),
                            style = MaterialTheme.typography.labelSmall,
                            color = if ((attempt.status ?: 0) >= 400) AgentLbColors.WarningAmber else AgentLbColors.TextMuted,
                        )
                    }
                }
            }
        }
    }
}

private fun formatInspectorTime(tsMs: Long): String {
    if (tsMs <= 0L) return "—"
    return SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(tsMs))
}
