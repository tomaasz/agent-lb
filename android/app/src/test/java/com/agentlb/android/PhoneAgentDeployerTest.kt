package com.agentlb.android

import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.PhoneAgentCli
import com.agentlb.android.core.PhoneAgentDeployer
import com.agentlb.android.core.PhoneDeployOptions
import com.agentlb.android.core.SHIZUKU_RELEASES_URL
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.ServerProfile
import com.agentlb.android.core.TERMUX_API_RELEASES_URL
import com.agentlb.android.core.TERMUX_RELEASES_URL
import com.agentlb.android.core.createPhoneClientKey
import com.agentlb.android.core.fetchClientKeys
import com.agentlb.android.core.revealClientKey
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class PhoneAgentDeployerTest {
    private val config = ServerConfig(
        profiles = listOf(ServerProfile("test", "Test", "https://lb.example.test", "test-admin-key")),
    )

    @Test
    fun sanitizesDefaultPhoneKeyName() {
        assertEquals("android-pixel-9-pro", PhoneAgentDeployer.defaultPhoneKeyName("Pixel 9 Pro"))
        assertEquals("android-sm-s928b", PhoneAgentDeployer.defaultPhoneKeyName("  SM-S928B!  "))
        assertEquals("android-phone", PhoneAgentDeployer.defaultPhoneKeyName("   "))
        assertEquals("android-phone", PhoneAgentDeployer.defaultPhoneKeyName(null))
    }

    @Test
    fun buildsTermuxBootstrapCommandWithSafeQuotingAndOptionalMaskedKey() {
        val options = PhoneDeployOptions(
            serverUrl = "https://agentlb.example.test/dashboard/",
            cli = PhoneAgentCli.BOTH,
            setupStorage = true,
            setupShizuku = true,
            enableExternalApps = true,
        )

        val promptOnly = PhoneAgentDeployer.buildTermuxSetupCommand(options, clientKey = null, includeKeyInline = false)
        assertFalse(promptOnly.startsWith(" "))
        assertTrue(promptOnly.contains("curl -fsSL 'https://agentlb.example.test/termux-setup.sh' -o \"\$HOME/.termux-agentlb-setup.sh\""))
        assertTrue(promptOnly.contains("bash \"\$HOME/.termux-agentlb-setup.sh\" --url 'https://agentlb.example.test' --agent both --storage --shizuku --enable-external-apps"))
        assertTrue(promptOnly.endsWith("; rm -f \"\$HOME/.termux-agentlb-setup.sh\""))
        assertFalse(promptOnly.contains("AGENT_LB_API_KEY="))

        val secret = "tc-fake-phone-key-1234567890"
        val preview = PhoneAgentDeployer.buildTermuxSetupCommand(
            options = options,
            clientKey = secret,
            includeKeyInline = true,
            maskKey = true,
        )
        assertTrue(preview.startsWith(" "))
        assertFalse(preview.contains(secret))
        assertTrue(preview.contains("AGENT_LB_API_KEY='tc-fak••••7890'"))

        val executable = PhoneAgentDeployer.buildTermuxSetupCommand(
            options = options,
            clientKey = secret,
            includeKeyInline = true,
            maskKey = false,
        )
        assertTrue(executable.startsWith(" "))
        assertTrue(executable.contains("AGENT_LB_API_KEY='tc-fake-phone-key-1234567890'"))
        assertFalse(executable.contains("termux-setup.sh?"))
    }

    @Test
    fun rejectsUnsafeUrlsAndControlCharacters() {
        for (badUrl in listOf("ftp://example.com", "https://example.com/foo bar", "https://example.com/\nrm -rf /")) {
            try {
                PhoneAgentDeployer.validateServerUrl(badUrl)
                fail("Expected IllegalArgumentException for $badUrl")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
        try {
            PhoneAgentDeployer.buildTermuxSetupCommand(
                options = PhoneDeployOptions(serverUrl = "https://lb.example.test"),
                clientKey = "tc-bad\nkey",
                includeKeyInline = true,
            )
            fail("Expected IllegalArgumentException for newline in key")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun allowsOnlyTrustedDownloadUrls() {
        assertTrue(PhoneAgentDeployer.isTrustedDownloadUrl(TERMUX_RELEASES_URL))
        assertTrue(PhoneAgentDeployer.isTrustedDownloadUrl(TERMUX_API_RELEASES_URL))
        assertTrue(PhoneAgentDeployer.isTrustedDownloadUrl(SHIZUKU_RELEASES_URL))
        assertTrue(PhoneAgentDeployer.isTrustedDownloadUrl("https://f-droid.org/packages/com.termux/"))
        assertFalse(PhoneAgentDeployer.isTrustedDownloadUrl("http://github.com/termux/termux-app/releases/latest"))
        assertFalse(PhoneAgentDeployer.isTrustedDownloadUrl("https://evil.example.com/termux/termux-app/releases/latest"))
        assertFalse(PhoneAgentDeployer.isTrustedDownloadUrl("https://github.com/other/repo/releases/latest"))
        assertFalse(PhoneAgentDeployer.isTrustedDownloadUrl("https://github.com/termux/termux-app/../../other/repo"))
        assertFalse(PhoneAgentDeployer.isTrustedDownloadUrl("https://f-droid.org/termux/termux-app/releases/latest"))
        assertFalse(PhoneAgentDeployer.isTrustedDownloadUrl("https://github.com/packages/com.termux/"))
    }

    @Test
    fun createsListsAndRevealsPhoneKeyWithRelayDisabled() = runTest {
        val requests = mutableListOf<Pair<String, String?>>()
        val api = api { request ->
            val body = request.body?.let { rb ->
                val buf = Buffer()
                rb.writeTo(buf)
                buf.readUtf8()
            }
            requests += request.url.encodedPath to body
            when (request.url.encodedPath) {
                "/agent-lb/api/keys" -> """
                    {"ok":true,"keys":[
                      {"name":"android-pixel-9","maskedKey":"tc-abc…1234","allowCredentialRelay":false,"created":"2026-12-07T09:00:00Z"},
                      {"name":"desktop","maskedKey":"tc-xyz…9999","allowCredentialRelay":true}
                    ]}
                """.trimIndent()
                "/agent-lb/api/keys/create" ->
                    """{"ok":true,"name":"android-pixel-9","key":"tc-created-phone-secret"}"""
                "/agent-lb/api/keys/reveal" ->
                    """{"ok":true,"name":"android-pixel-9","key":"tc-revealed-phone-secret"}"""
                else -> error("Unexpected path: ${request.url.encodedPath}")
            }
        }

        val list = api.fetchClientKeys(config)
        assertEquals(2, list.size)
        assertEquals("android-pixel-9", list[0].name)
        assertFalse(list[0].allowCredentialRelay)
        assertTrue(list[1].allowCredentialRelay)

        val created = api.createPhoneClientKey(config, "android-pixel-9")
        assertEquals("android-pixel-9", created.name)
        assertEquals("tc-created-phone-secret", created.key)
        assertFalse(created.allowCredentialRelay)

        val revealed = api.revealClientKey(config, "android-pixel-9")
        assertEquals("tc-revealed-phone-secret", revealed)

        val createBody = requests[1].second!!
        assertEquals(
            api.json.parseToJsonElement("""{"name":"android-pixel-9","allowCredentialRelay":false}"""),
            api.json.parseToJsonElement(createBody),
        )
        val revealBody = requests[2].second!!
        assertEquals(
            api.json.parseToJsonElement("""{"name":"android-pixel-9"}"""),
            api.json.parseToJsonElement(revealBody),
        )
    }

    private fun api(response: (Request) -> String): AgentLbApiClient {
        val http = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            assertEquals("test-admin-key", request.header("x-api-key"))
            Response.Builder()
                .request(request)
                .protocol(Protocol.HTTP_1_1)
                .code(200)
                .message("OK")
                .body(response(request).toResponseBody())
                .build()
        }.build()
        return AgentLbApiClient(http)
    }
}
