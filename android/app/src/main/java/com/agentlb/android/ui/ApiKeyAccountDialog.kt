package com.agentlb.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.ApiKeyPresetOption
import com.agentlb.android.core.PoolAccount
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.ui.theme.AgentLbColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
fun ApiKeyAccountDialog(
    existing: PoolAccount?,
    config: ServerConfig,
    api: AgentLbApiClient,
    onDismiss: () -> Unit,
    onSaved: (String) -> Unit,
) {
    val isEdit = existing != null
    val scope = rememberCoroutineScope()
    val initialPreset = existing?.preset?.lowercase()?.takeIf { id ->
        ApiKeyPresetOption.BUILT_IN.any { it.id == id }
    } ?: ""

    var selectedPresetId by remember(existing) { mutableStateOf(initialPreset) }
    var name by remember(existing) { mutableStateOf(existing?.name.orEmpty()) }
    var provider by remember(existing) {
        mutableStateOf(
            when {
                existing?.preset.equals("grok", ignoreCase = true) -> "codex"
                !existing?.provider.isNullOrBlank() -> existing!!.provider
                else -> "anthropic"
            },
        )
    }
    var apiKey by remember(existing) { mutableStateOf("") }
    var upstream by remember(existing) { mutableStateOf(existing?.upstream.orEmpty()) }
    var authMode by remember(existing) {
        mutableStateOf(existing?.authMode?.takeIf { it.isNotBlank() } ?: "bearer")
    }
    var defaultModel by remember(existing) { mutableStateOf(existing?.defaultModel.orEmpty()) }
    var mapAllModels by remember(existing) {
        mutableStateOf(existing?.modelMap?.containsKey("*") == true)
    }
    var quotaUrl by remember(existing) { mutableStateOf(existing?.quotaUrl.orEmpty()) }
    var allowPrivateUpstream by remember(existing) {
        mutableStateOf(existing?.allowPrivateUpstream == true)
    }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val activePreset = ApiKeyPresetOption.BUILT_IN.firstOrNull { it.id == selectedPresetId }
    val presetOptions = remember { listOf("") + ApiKeyPresetOption.BUILT_IN.map { it.id } }
    val providerOptions = listOf("anthropic", "codex")
    val authModeOptions = listOf("bearer", "x-api-key")

    val keyRequired = !isEdit && (activePreset == null || activePreset.requiresApiKey || !allowPrivateUpstream)
    val canSave = !saving && (!isEdit || name.trim().isNotEmpty()) && (!keyRequired || apiKey.trim().isNotEmpty())

    AlertDialog(
        onDismissRequest = { if (!saving) onDismiss() },
        title = {
            Text(if (isEdit) "Edytuj konto API: ${existing!!.name}" else "Dodaj konto API / BYOK")
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 480.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (saving) {
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }
                if (!error.isNullOrBlank()) {
                    Text(
                        text = error!!,
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.ErrorRed,
                    )
                }

                SelectionMenu(
                    label = "Preset dostawcy",
                    selected = selectedPresetId,
                    options = presetOptions,
                    optionLabel = { id ->
                        if (id.isEmpty()) "Własny (Anthropic / OpenAI)"
                        else ApiKeyPresetOption.BUILT_IN.firstOrNull { it.id == id }?.label ?: id
                    },
                    onSelect = { nextId ->
                        selectedPresetId = nextId
                        val preset = ApiKeyPresetOption.BUILT_IN.firstOrNull { it.id == nextId }
                        if (preset != null) {
                            provider = preset.provider
                            upstream = preset.upstream
                            authMode = preset.authMode
                            defaultModel = preset.defaultModel
                            quotaUrl = preset.quotaUrl.orEmpty()
                            allowPrivateUpstream = preset.isLocal
                        }
                    },
                )

                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text(if (isEdit) "Nazwa konta" else "Nazwa konta (opcjonalnie)") },
                    singleLine = true,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                )

                OutlinedTextField(
                    value = apiKey,
                    onValueChange = { apiKey = it },
                    label = {
                        Text(
                            if (isEdit) "Nowy klucz API (puste = bez zmian)"
                            else if (!keyRequired) "Klucz API (opcjonalnie dla lokalnego)"
                            else "Klucz API",
                        )
                    },
                    singleLine = true,
                    enabled = !saving,
                    visualTransformation = PasswordVisualTransformation(),
                    modifier = Modifier.fillMaxWidth(),
                )

                if (selectedPresetId != "grok") {
                    SelectionMenu(
                        label = "Protokół API",
                        selected = provider,
                        options = providerOptions,
                        optionLabel = { if (it == "codex") "OpenAI / Codex" else "Anthropic / Claude" },
                        onSelect = { provider = it },
                        enabled = !saving,
                    )
                }

                OutlinedTextField(
                    value = upstream,
                    onValueChange = { upstream = it },
                    label = { Text("Adres upstream URL (np. https://api.miraiapi.com)") },
                    singleLine = true,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                )

                SelectionMenu(
                    label = "Nagłówek autoryzacji",
                    selected = authMode,
                    options = authModeOptions,
                    optionLabel = { if (it == "bearer") "Authorization: Bearer" else "x-api-key" },
                    onSelect = { authMode = it },
                    enabled = !saving,
                )

                OutlinedTextField(
                    value = defaultModel,
                    onValueChange = { defaultModel = it },
                    label = { Text("Domyślny model (np. deepseek-v4.1-flash-1214)") },
                    singleLine = true,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "Mapuj wszystkie modele na domyślny (*)",
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.weight(1f),
                    )
                    Switch(checked = mapAllModels, onCheckedChange = { mapAllModels = it }, enabled = !saving)
                }

                OutlinedTextField(
                    value = quotaUrl,
                    onValueChange = { quotaUrl = it },
                    label = { Text("URL panelu limitów (opcjonalnie)") },
                    singleLine = true,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "Lokalny / LAN upstream (HTTP / prywatne IP)",
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.weight(1f),
                    )
                    Switch(checked = allowPrivateUpstream, onCheckedChange = { allowPrivateUpstream = it }, enabled = !saving)
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    if (saving) return@TextButton
                    saving = true
                    error = null
                    val effectiveProvider = if (selectedPresetId == "grok") "codex" else provider
                    val effectiveKey = apiKey.trim().takeIf { it.isNotEmpty() }
                    val effectivePreset = selectedPresetId.takeIf { it.isNotEmpty() || isEdit }
                    val effectiveUpstream = upstream.trim().takeIf { it.isNotEmpty() || isEdit }
                    val effectiveDefaultModel = defaultModel.trim().takeIf { it.isNotEmpty() || isEdit }
                    val effectiveQuotaUrl = quotaUrl.trim().takeIf { it.isNotEmpty() || isEdit }
                    scope.launch {
                        try {
                            val res = if (isEdit) {
                                api.editApiKeyAccount(
                                    config = config,
                                    idOrName = existing!!.stableId,
                                    newName = name.trim(),
                                    provider = effectiveProvider,
                                    apiKey = effectiveKey,
                                    preset = effectivePreset,
                                    upstream = effectiveUpstream,
                                    authMode = authMode,
                                    defaultModel = effectiveDefaultModel,
                                    mapAllModels = mapAllModels,
                                    quotaUrl = effectiveQuotaUrl,
                                    allowPrivateUpstream = allowPrivateUpstream,
                                )
                            } else {
                                api.addApiKeyAccount(
                                    config = config,
                                    name = name.trim().takeIf { it.isNotEmpty() },
                                    provider = effectiveProvider,
                                    apiKey = effectiveKey,
                                    preset = effectivePreset,
                                    upstream = effectiveUpstream,
                                    authMode = authMode,
                                    defaultModel = effectiveDefaultModel,
                                    mapAllModels = mapAllModels,
                                    quotaUrl = effectiveQuotaUrl,
                                    allowPrivateUpstream = allowPrivateUpstream,
                                )
                            }
                            if (!res.ok) {
                                throw IllegalStateException(
                                    res.error ?: if (isEdit) "Nie udało się zapisać zmian konta API" else "Nie udało się dodać konta API",
                                )
                            }
                            val label = res.account ?: name.trim().ifBlank { effectivePreset ?: effectiveProvider }
                            onSaved(if (isEdit) "Zapisano konto API: $label" else "Dodano konto API: $label")
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            error = e.message ?: "Operacja nie powiodła się"
                            saving = false
                        }
                    }
                },
                enabled = canSave,
            ) {
                Text(if (saving) "Zapisywanie…" else if (isEdit) "Zapisz" else "Dodaj")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !saving) {
                Text("Anuluj")
            }
        },
    )
}
