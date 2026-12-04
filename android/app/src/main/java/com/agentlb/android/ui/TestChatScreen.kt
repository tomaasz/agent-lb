package com.agentlb.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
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
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.agentlb.android.ui.theme.AgentLbColors

@Composable
fun TestChatScreen(
    state: AgentLbUiState,
    onSend: (provider: String, account: String?, model: String?, message: String) -> Unit,
) {
    var provider by rememberSaveable { mutableStateOf("anthropic") }
    var targetAccount by rememberSaveable { mutableStateOf("") }
    var model by rememberSaveable { mutableStateOf("") }
    var prompt by rememberSaveable { mutableStateOf("Test połączenia. Odpowiedz krótko: OK.") }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            listOf(
                "anthropic" to "Claude",
                "codex" to "Codex",
                "agy" to "AGY Gemini",
            ).forEach { (id, label) ->
                FilterChip(
                    selected = provider == id,
                    onClick = {
                        provider = id
                        targetAccount = ""
                        model = ""
                    },
                    label = { Text(label) },
                )
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OutlinedTextField(
                value = targetAccount,
                onValueChange = { targetAccount = it },
                label = { Text("Konto (opcjonalnie)") },
                placeholder = { Text("auto") },
                singleLine = true,
                modifier = Modifier.weight(1f),
            )
            OutlinedTextField(
                value = model,
                onValueChange = { model = it },
                label = { Text("Model (opcjonalnie)") },
                placeholder = {
                    Text(
                        when (provider) {
                            "codex" -> "gpt-5.6-sol"
                            "agy" -> "gemini-4-..."
                            else -> "claude-haiku-4-5..."
                        },
                    )
                },
                singleLine = true,
                modifier = Modifier.weight(1f),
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
                        provider,
                        targetAccount.ifBlank { null },
                        model.ifBlank { null },
                        prompt,
                    )
                },
                enabled = !state.isSendingChat && prompt.isNotBlank(),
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

        LazyColumn(
            modifier = Modifier.weight(1f),
            contentPadding = PaddingValues(vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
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
}
