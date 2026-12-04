package com.agentlb.android.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

object AgentLbColors {
    val Background = Color(0xFF0D1117)
    val Surface = Color(0xFF161B22)
    val SurfaceVariant = Color(0xFF21262D)
    val Border = Color(0xFF30363D)
    val TextPrimary = Color(0xFFE6EDF3)
    val TextMuted = Color(0xFF8B949E)
    val AccentBlue = Color(0xFF58A6FF)
    val HealthyGreen = Color(0xFF3FB950)
    val ErrorRed = Color(0xFFF85149)
    val WarningAmber = Color(0xFFD29922)
    val PurpleClaude = Color(0xFFBC8CFF)
}

private val AgentLbDarkScheme = darkColorScheme(
    primary = AgentLbColors.AccentBlue,
    onPrimary = Color(0xFF041C32),
    primaryContainer = Color(0xFF132D4A),
    onPrimaryContainer = Color(0xFFD1E8FF),
    secondary = AgentLbColors.HealthyGreen,
    onSecondary = Color(0xFF06210E),
    tertiary = AgentLbColors.PurpleClaude,
    background = AgentLbColors.Background,
    onBackground = AgentLbColors.TextPrimary,
    surface = AgentLbColors.Surface,
    onSurface = AgentLbColors.TextPrimary,
    surfaceVariant = AgentLbColors.SurfaceVariant,
    onSurfaceVariant = AgentLbColors.TextMuted,
    outline = AgentLbColors.Border,
    error = AgentLbColors.ErrorRed,
    onError = Color(0xFF2B0707),
    errorContainer = Color(0xFF3B1214),
    onErrorContainer = Color(0xFFFFD8D6),
)

@Composable
fun AgentLbTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = AgentLbDarkScheme,
        content = content,
    )
}
