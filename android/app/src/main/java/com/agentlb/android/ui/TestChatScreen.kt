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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AgyAccountsResponse
import com.agentlb.android.core.ChatModel
import com.agentlb.android.ui.theme.AgentLbColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

private val chatProviders = mapOf(
    "anthropic" to "Claude",
    "codex" to "Codex",
    "grok" to "Grok",
    "byok" to "BYOK",
    "agy" to "AGY Gemini",
    "muse" to "Muse",
)
private const val CUSTOM_MODEL_OPTION = ""
private val codexEfforts = mapOf(
    "" to "Domyślne",
    "none" to "Wyłączone",
    "minimal" to "Minimalne",
    "low" to "Niskie",
    "medium" to "Średnie",
    "high" to "Wysokie",
    "xhigh" to "Bardzo wysokie",
    "max" to "Maksymalne",
)

internal fun chatModelsFor(
    catalog: List<ChatModel>,
    provider: String,
    agy: AgyAccountsResponse?,
    accountId: String?,
    accountDefaultModel: String? = null,
): List<ChatModel> {
    val providerModels = catalog.filter { it.provider == provider && it.id.isNotBlank() }
    val hiddenIds = providerModels.filter { it.visibility == "hide" || it.visibility == "hidden" }
        .map { it.id }.toSet()
    val visible = providerModels.filterNot { it.id in hiddenIds }.distinctBy { it.id }
    val withAccountDefault = if (!accountDefaultModel.isNullOrBlank() && visible.none { it.id == accountDefaultModel }) {
        listOf(ChatModel(accountDefaultModel, provider)) + visible
    } else {
        visible
    }
    if (provider != "agy") return withAccountDefault

    val accountModels = agy?.accounts?.firstOrNull { it.id == accountId }?.modelCatalog?.models.orEmpty()
    val modelIds = when {
        accountModels.isNotEmpty() -> accountModels
        visible.isEmpty() -> agy?.models.orEmpty()
        else -> return visible
    }
    val labels = visible.associateBy { it.id }
    return modelIds.distinct().filter { it.isNotBlank() && it !in hiddenIds }.map { id ->
        labels[id] ?: ChatModel(id, provider)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TestChatScreen(
    state: AgentLbUiState,
    fetchModels: suspend () -> List<ChatModel>,
    onSend: (provider: String, account: String?, model: String?, effort: String?, message: String) -> Unit,
) {
    var preferredProvider by rememberSaveable { mutableStateOf("anthropic") }
    val provider = preferredProvider
    val providerUnavailable = (provider == "agy" && state.agy?.visible == false) ||
        (provider == "muse" && state.muse?.enabled == false)
    var targetAccount by rememberSaveable(provider) { mutableStateOf<String?>(null) }
    var modelId by rememberSaveable(provider) { mutableStateOf<String?>(null) }
    var customModel by rememberSaveable(provider) { mutableStateOf("") }
    var effort by rememberSaveable { mutableStateOf("") }
    var prompt by rememberSaveable { mutableStateOf("Test połączenia. Odpowiedz krótko: OK.") }
    var catalog by remember { mutableStateOf(emptyList<ChatModel>()) }
    var catalogFailed by remember { mutableStateOf(false) }
    var isLoadingCatalog by remember { mutableStateOf(true) }
    var reload by remember { mutableIntStateOf(0) }
    val historyScroll = rememberLazyListState()
    val latestEntryId = state.chatEntries.firstOrNull()?.id
    var seenEntryId by remember { mutableStateOf(latestEntryId) }

    LaunchedEffect(latestEntryId) {
        if (latestEntryId != null && latestEntryId != seenEntryId) {
            historyScroll.animateScrollToItem(1)
        }
        seenEntryId = latestEntryId
    }

    LaunchedEffect(reload) {
        while (true) {
            try {
                catalog = fetchModels()
                catalogFailed = false
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                catalogFailed = true
            } finally {
                isLoadingCatalog = false
            }
            delay(30_000)
        }
    }

    val accounts = when (provider) {
        "agy" -> {
            val now = System.currentTimeMillis()
            state.agy?.accounts.orEmpty().filter { it.id.isNotBlank() }.associate { account ->
                val note = when {
                    !account.enabled -> "wyłączone"
                    account.isRestricted -> "błąd"
                    (account.quotaUntil ?: 0) > now -> "limit"
                    account.pinned -> "przypięte"
                    else -> null
                }
                account.id to account.displayName.withNote(note)
            }
        }
        "muse" -> {
            state.muse?.accounts.orEmpty().filter { it.name.isNotBlank() }.associate { account ->
                val note = when {
                    !account.enabled -> "wyłączone"
                    account.state == "token_limited" -> "limit"
                    account.state == "awaiting_approval" || account.awaitingApproval -> "zatwierdzenie"
                    account.state == "login_required" || !account.hasAnyAuth -> "logowanie"
                    account.state != "healthy" -> "błąd"
                    account.museCodeConnected && !account.hasSession -> "API OAuth"
                    else -> account.usage?.weeklyUsedPct?.let { "$it%" }
                }
                account.name to account.name.withNote(note)
            }
        }
        "grok" -> {
            state.status?.accounts.orEmpty().filter { it.isGrok && it.name.isNotBlank() }.associate { account ->
                val note = when {
                    account.disabled -> "wyłączone"
                    account.unavailable in listOf("quota", "throttled", "upstream-rejected") -> "limit"
                    account.unavailable != null || account.status == "error" -> "błąd"
                    else -> null
                }
                account.name to account.name.withNote(note)
            }
        }
        else -> {
            state.status?.accounts.orEmpty().filter {
                !it.isGrok && it.provider == provider && it.name.isNotBlank()
            }.associate { account ->
                val note = when {
                    account.disabled -> "wyłączone"
                    account.unavailable in listOf("quota", "throttled", "upstream-rejected") -> "limit"
                    account.unavailable != null || account.status == "error" -> "błąd"
                    else -> null
                }
                account.name to account.name.withNote(note)
            }
        }
    }
    val selectedPoolDefaultModel = state.status?.accounts
        ?.firstOrNull { it.name == targetAccount }
        ?.defaultModel
    val models = if (provider == "muse") {
        emptyMap()
    } else {
        chatModelsFor(catalog, provider, state.agy, targetAccount, selectedPoolDefaultModel).associateBy { it.id }
    }
    val accountUnavailable = targetAccount != null && targetAccount !in accounts
    val modelUnavailable = provider != "muse" && modelId != null && modelId != CUSTOM_MODEL_OPTION && modelId !in models
    val model = if (provider == "muse") null else if (modelId == CUSTOM_MODEL_OPTION) customModel.trim() else modelId
    val hasGrokAccounts = state.status?.accounts?.any { it.isGrok } == true
    val hasByokAccounts = state.status?.accounts?.any { it.provider == "byok" } == true
    val hasMuseProvider = state.muse?.enabled == true || state.muse?.accounts?.isNotEmpty() == true

    LazyColumn(
        state = historyScroll,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    chatProviders.forEach { (id, label) ->
                        val visible = when (id) {
                            "agy" -> state.agy?.visible != false
                            "grok" -> hasGrokAccounts || provider == "grok"
                            "byok" -> hasByokAccounts || provider == "byok"
                            "muse" -> hasMuseProvider || provider == "muse"
                            else -> true
                        }
                        if (visible) {
                            FilterChip(
                                selected = provider == id,
                                onClick = { preferredProvider = id },
                                label = { Text(label) },
                            )
                        }
                    }
                }
                if (providerUnavailable) {
                    Text(
                        if (provider == "muse") {
                            "Muse jest wyłączone na tym serwerze. Wybierz innego dostawcę."
                        } else {
                            "AGY jest wyłączone na tym serwerze. Wybierz innego dostawcę."
                        },
                    )
                }
                SelectionMenu(
                    label = "Konto",
                    selected = targetAccount,
                    options = listOf(null) + accounts.keys,
                    optionLabel = { id -> id?.let { accounts[it] ?: it } ?: "Automatycznie" },
                    onSelect = { targetAccount = it },
                    enabled = accounts.isNotEmpty() || targetAccount != null,
                    supportingText = if (accountUnavailable) "Wybrane konto jest niedostępne." else null,
                )
                if (provider != "muse") {
                    SelectionMenu(
                        label = "Model",
                        selected = modelId,
                        options = listOf(null) + models.keys + CUSTOM_MODEL_OPTION,
                        optionLabel = { id ->
                            when (id) {
                                null -> "Domyślny"
                                CUSTOM_MODEL_OPTION -> "Wpisz identyfikator modelu"
                                else -> models[id]?.displayName ?: id
                            }
                        },
                        onSelect = { modelId = it },
                        supportingText = when {
                            modelUnavailable && !isLoadingCatalog -> "Wybrany model jest niedostępny."
                            models.isNotEmpty() -> null
                            isLoadingCatalog -> "Pobieranie listy modeli…"
                            catalogFailed -> "Nie udało się pobrać listy modeli."
                            else -> "Serwer nie zwrócił modeli dla tego dostawcy."
                        },
                    )
                    if (modelId == CUSTOM_MODEL_OPTION) {
                        OutlinedTextField(
                            value = customModel,
                            onValueChange = { customModel = it },
                            label = { Text("Identyfikator modelu") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    if (catalogFailed) {
                        TextButton(onClick = {
                            isLoadingCatalog = true
                            catalogFailed = false
                            reload++
                        }) { Text("Odśwież listę modeli") }
                    }
                }
                if (provider == "codex") {
                    SelectionMenu(
                        label = "Poziom rozumowania",
                        selected = effort,
                        options = codexEfforts.keys.toList(),
                        optionLabel = codexEfforts::getValue,
                        onSelect = { effort = it },
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedTextField(
                        value = prompt,
                        onValueChange = { prompt = it },
                        label = { Text("Wiadomość testowa") },
                        maxLines = 3,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(
                        onClick = {
                            onSend(
                                provider, targetAccount, model,
                                effort.takeIf { provider == "codex" && it.isNotEmpty() }, prompt,
                            )
                        },
                        enabled = !state.isSendingChat && !providerUnavailable && prompt.isNotBlank() &&
                            !accountUnavailable && !modelUnavailable && model?.isBlank() != true,
                    ) {
                        if (state.isSendingChat) {
                            CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp)
                        } else {
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.Send,
                                contentDescription = "Wyślij",
                                tint = AgentLbColors.AccentBlue,
                            )
                        }
                    }
                }
            }
        }
        if (state.chatEntries.isEmpty()) {
            item {
                Text(
                    text = "Wyślij wiadomość testową, aby zweryfikować działanie wybranego dostawcy lub konkretnego konta.",
                    style = MaterialTheme.typography.bodySmall,
                    color = AgentLbColors.TextMuted,
                )
            }
        }
        items(state.chatEntries, key = { it.id }) { entry ->
            Card(
                colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
                border = BorderStroke(
                    1.dp,
                    if (entry.ok) AgentLbColors.HealthyGreen else AgentLbColors.ErrorRed,
                ),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    modifier = Modifier.padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = "${entry.provider.uppercase()} · ${entry.accountLabel}",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold,
                            color = AgentLbColors.AccentBlue,
                        )
                        val meta = buildString {
                            append(entry.modelLabel)
                            entry.durationMs?.let { append(" · ${it}ms") }
                            entry.totalTokens?.takeIf { it > 0 }?.let { append(" · $it tok") }
                        }
                        Text(
                            text = meta,
                            style = MaterialTheme.typography.labelSmall,
                            color = AgentLbColors.TextMuted,
                        )
                    }
                    Text(
                        text = "> ${entry.prompt}",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.TextMuted,
                    )
                    Text(
                        text = entry.reply,
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (entry.ok) AgentLbColors.TextPrimary else AgentLbColors.ErrorRed,
                    )
                }
            }
        }
    }
}
private fun String.withNote(note: String?): String =
    if (note == null) this else "$this [$note]"
