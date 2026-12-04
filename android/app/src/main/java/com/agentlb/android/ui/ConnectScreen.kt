package com.agentlb.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Balance
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import com.agentlb.android.ui.theme.AgentLbColors

@Composable
fun ConnectScreen(
    initialUrl: String,
    isConnecting: Boolean,
    error: String?,
    onConnect: (name: String, url: String, apiKey: String) -> Unit,
    onCancel: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    var serverName by rememberSaveable { mutableStateOf("") }
    var serverUrl by rememberSaveable { mutableStateOf(initialUrl) }
    var apiKey by rememberSaveable { mutableStateOf("") }
    var showKey by rememberSaveable { mutableStateOf(false) }

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .imePadding()
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            imageVector = Icons.Rounded.Balance,
            contentDescription = null,
            tint = AgentLbColors.AccentBlue,
            modifier = Modifier.size(56.dp),
        )
        Spacer(Modifier.height(12.dp))
        Text(
            text = if (onCancel != null) "Dodaj serwer Agent LB" else "Agent LB",
            style = MaterialTheme.typography.headlineMedium,
            fontWeight = FontWeight.Bold,
        )
        Text(
            text = "Panel mobilny dla Androida 17 (Claude · Codex · AGY)",
            style = MaterialTheme.typography.bodyMedium,
            color = AgentLbColors.TextMuted,
        )
        Spacer(Modifier.height(24.dp))

        Card(
            colors = CardDefaults.cardColors(containerColor = AgentLbColors.Surface),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                OutlinedTextField(
                    value = serverName,
                    onValueChange = { serverName = it },
                    label = { Text("Nazwa serwera (opcjonalnie)") },
                    placeholder = { Text("np. Produkcja, Domowy") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )

                OutlinedTextField(
                    value = serverUrl,
                    onValueChange = { serverUrl = it },
                    label = { Text("Adres serwera Agent LB") },
                    placeholder = { Text("https://twoj-host lub http://100.x.y.z:3456") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                    modifier = Modifier.fillMaxWidth(),
                )

                OutlinedTextField(
                    value = apiKey,
                    onValueChange = { apiKey = it },
                    label = { Text("Klucz API administratora") },
                    placeholder = { Text("tc-...") },
                    singleLine = true,
                    visualTransformation = if (showKey) VisualTransformation.None else PasswordVisualTransformation(),
                    trailingIcon = {
                        IconButton(onClick = { showKey = !showKey }) {
                            Icon(
                                imageVector = if (showKey) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                contentDescription = if (showKey) "Ukryj klucz" else "Pokaż klucz",
                            )
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )

                if (serverUrl.trim().startsWith("http://", ignoreCase = true)) {
                    Text(
                        text = "Połączenie po HTTP — zalecane tylko w prywatnej sieci Tailscale/LAN.",
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.WarningAmber,
                    )
                }

                if (!error.isNullOrBlank()) {
                    Text(
                        text = error,
                        style = MaterialTheme.typography.bodySmall,
                        color = AgentLbColors.ErrorRed,
                    )
                }

                Button(
                    onClick = { onConnect(serverName, serverUrl, apiKey) },
                    enabled = !isConnecting && serverUrl.isNotBlank() && apiKey.isNotBlank(),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    if (isConnecting) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            strokeWidth = 2.dp,
                        )
                    } else {
                        Text("Połącz z serwerem")
                    }
                }

                if (onCancel != null) {
                    OutlinedButton(
                        onClick = onCancel,
                        enabled = !isConnecting,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Anuluj")
                    }
                }

                Text(
                    text = "Klucze API są szyfrowane w Android Keystore (AES-256-GCM) i nigdy nie są kopiowane do kopii zapasowej w chmurze.",
                    style = MaterialTheme.typography.labelSmall,
                    color = AgentLbColors.TextMuted,
                )
            }
        }
    }
}
