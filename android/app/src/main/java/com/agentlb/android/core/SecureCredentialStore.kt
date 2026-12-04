package com.agentlb.android.core

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Encrypts Agent LB server profiles and master API keys at rest using hardware-backed
 * Android Keystore (AES-256-GCM with random 12-byte IV per write).
 * Seamlessly migrates v1.0 single-server configs into multi-server profiles.
 */
class SecureCredentialStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        explicitNulls = false
    }

    fun loadConfig(): ServerConfig {
        val alertsEnabled = prefs.getBoolean(KEY_ALERTS_ENABLED, true)
        val pollSeconds = prefs.getInt(KEY_POLL_SECONDS, 15).coerceIn(5, 120)
        var activeId = prefs.getString(KEY_ACTIVE_PROFILE_ID, null)
        var profiles = loadEncryptedProfiles()

        // Seamless migration from v1.0 single-server storage
        if (profiles.isEmpty()) {
            val legacyUrl = prefs.getString(KEY_LEGACY_BASE_URL, "").orEmpty().trim()
            val legacyEnc = prefs.getString(KEY_LEGACY_API_KEY_ENC, null)
            val legacyKey = legacyEnc?.let { decrypt(it) }.orEmpty().trim()
            if (legacyUrl.isNotBlank() && legacyKey.isNotBlank()) {
                val migrated = ServerProfile(
                    id = UUID.randomUUID().toString(),
                    name = defaultProfileName(legacyUrl),
                    baseUrl = legacyUrl,
                    apiKey = legacyKey,
                )
                profiles = listOf(migrated)
                activeId = migrated.id
                saveEncryptedProfiles(profiles, activeId)
                prefs.edit()
                    .remove(KEY_LEGACY_BASE_URL)
                    .remove(KEY_LEGACY_API_KEY_ENC)
                    .apply()
            }
        }

        val resolvedActiveId = profiles.firstOrNull { it.id == activeId }?.id ?: profiles.firstOrNull()?.id
        return ServerConfig(
            profiles = profiles,
            activeProfileId = resolvedActiveId,
            backgroundAlertsEnabled = alertsEnabled,
            pollIntervalSeconds = pollSeconds,
        )
    }

    fun saveConfig(config: ServerConfig) {
        val sanitized = config.profiles.map {
            it.copy(
                name = it.name.trim().ifBlank { defaultProfileName(it.baseUrl) },
                baseUrl = it.baseUrl.trim(),
                apiKey = it.apiKey.trim(),
            )
        }.filter { it.baseUrl.isNotBlank() && it.apiKey.isNotBlank() }

        val activeId = sanitized.firstOrNull { it.id == config.activeProfileId }?.id
            ?: sanitized.firstOrNull()?.id

        saveEncryptedProfiles(sanitized, activeId)
        prefs.edit()
            .putBoolean(KEY_ALERTS_ENABLED, config.backgroundAlertsEnabled)
            .putInt(KEY_POLL_SECONDS, config.pollIntervalSeconds.coerceIn(5, 120))
            .apply()
    }

    fun clearAllCredentials() {
        val editor = prefs.edit()
            .remove(KEY_PROFILES_ENC)
            .remove(KEY_ACTIVE_PROFILE_ID)
            .remove(KEY_LEGACY_BASE_URL)
            .remove(KEY_LEGACY_API_KEY_ENC)
            .remove(KEY_WIDGET_SNAPSHOT)
        prefs.all.keys
            .filter { it == KEY_ALERT_SNAPSHOT || it.startsWith("${KEY_ALERT_SNAPSHOT}_") }
            .forEach { editor.remove(it) }
        editor.apply()
    }

    fun loadAlertSnapshot(profileId: String? = null): Set<String> {
        val key = if (profileId.isNullOrBlank()) KEY_ALERT_SNAPSHOT else "${KEY_ALERT_SNAPSHOT}_$profileId"
        return prefs.getStringSet(key, emptySet())?.toSet() ?: emptySet()
    }

    fun saveAlertSnapshot(keys: Set<String>, profileId: String? = null) {
        val key = if (profileId.isNullOrBlank()) KEY_ALERT_SNAPSHOT else "${KEY_ALERT_SNAPSHOT}_$profileId"
        prefs.edit().putStringSet(key, keys).apply()
    }

    fun loadWidgetSnapshot(): WidgetSnapshot? {
        val raw = prefs.getString(KEY_WIDGET_SNAPSHOT, null) ?: return null
        return runCatching { json.decodeFromString<WidgetSnapshot>(raw) }.getOrNull()
    }

    fun saveWidgetSnapshot(snapshot: WidgetSnapshot) {
        prefs.edit().putString(KEY_WIDGET_SNAPSHOT, json.encodeToString(snapshot)).apply()
    }

    private fun loadEncryptedProfiles(): List<ServerProfile> {
        val enc = prefs.getString(KEY_PROFILES_ENC, null) ?: return emptyList()
        val raw = decrypt(enc)
        if (raw.isBlank()) return emptyList()
        return runCatching { json.decodeFromString<List<ServerProfile>>(raw) }.getOrDefault(emptyList())
    }

    private fun saveEncryptedProfiles(profiles: List<ServerProfile>, activeId: String?) {
        val editor = prefs.edit()
        if (profiles.isEmpty()) {
            editor.remove(KEY_PROFILES_ENC).remove(KEY_ACTIVE_PROFILE_ID)
        } else {
            editor.putString(KEY_PROFILES_ENC, encrypt(json.encodeToString(profiles)))
            editor.putString(KEY_ACTIVE_PROFILE_ID, activeId)
        }
        editor.apply()
    }

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing
        val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        keyGen.init(spec)
        return keyGen.generateKey()
    }

    private fun encrypt(plaintext: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(1 + iv.size + ciphertext.size)
        combined[0] = iv.size.toByte()
        System.arraycopy(iv, 0, combined, 1, iv.size)
        System.arraycopy(ciphertext, 0, combined, 1 + iv.size, ciphertext.size)
        return Base64.encodeToString(combined, Base64.NO_WRAP)
    }

    private fun decrypt(encoded: String): String {
        return runCatching {
            val combined = Base64.decode(encoded, Base64.NO_WRAP)
            if (combined.size < 2) return ""
            val ivLen = combined[0].toInt() and 0xFF
            if (ivLen <= 0 || combined.size <= 1 + ivLen) return ""
            val iv = combined.copyOfRange(1, 1 + ivLen)
            val ciphertext = combined.copyOfRange(1 + ivLen, combined.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            String(cipher.doFinal(ciphertext), Charsets.UTF_8)
        }.getOrDefault("")
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "agentlb_api_key_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val PREFS_NAME = "agentlb_secure_prefs"
        private const val KEY_PROFILES_ENC = "profiles_enc_v2"
        private const val KEY_ACTIVE_PROFILE_ID = "active_profile_id"
        private const val KEY_LEGACY_BASE_URL = "base_url"
        private const val KEY_LEGACY_API_KEY_ENC = "api_key_enc"
        private const val KEY_ALERTS_ENABLED = "alerts_enabled"
        private const val KEY_POLL_SECONDS = "poll_seconds"
        private const val KEY_ALERT_SNAPSHOT = "alert_snapshot"
        private const val KEY_WIDGET_SNAPSHOT = "widget_snapshot"

        fun defaultProfileName(url: String): String {
            val host = url
                .removePrefix("https://")
                .removePrefix("http://")
                .substringBefore('/')
                .substringBefore(':')
            return host.ifBlank { "Serwer Agent LB" }
        }
    }
}
