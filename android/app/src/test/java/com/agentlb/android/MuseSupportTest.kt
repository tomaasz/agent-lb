package com.agentlb.android

import com.agentlb.android.core.AccountError
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgentLbApiException
import com.agentlb.android.core.AlertSeverity
import com.agentlb.android.core.AlertsResponse
import com.agentlb.android.core.FleetAlertEvaluator
import com.agentlb.android.core.MuseAccount
import com.agentlb.android.core.MuseAccountsResponse
import com.agentlb.android.core.MuseUsageCheck
import com.agentlb.android.core.PoolAccount
import com.agentlb.android.core.ServerAlertRule
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.ServerProfile
import com.agentlb.android.core.StatusResponse
import com.agentlb.android.core.countMuseRenewCandidates
import com.agentlb.android.core.formatMuseBusyPill
import com.agentlb.android.core.formatMuseDisplayName
import com.agentlb.android.core.formatMuseUsageCheckLine
import com.agentlb.android.core.hasFreshCookielessVmCheck
import com.agentlb.android.core.sortMuseAccounts
import com.agentlb.android.ui.formatMuseRelativeTime
import com.agentlb.android.ui.museStateBadge
import com.agentlb.android.widget.AgentLbWidgetProvider
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MuseSupportTest {

    @Test
    fun parsesMuseEndpointsAndUsesExpectedHttpMethodsAndPaths() = runTest {
        val calls = mutableListOf<String>()
        val api = AgentLbApiClient(
            OkHttpClient.Builder().addInterceptor { chain ->
                val req = chain.request()
                assertEquals("admin-secret", req.header("x-api-key"))
                val key = "${req.method} ${req.url.encodedPath}"
                calls += key
                val payload = when (key) {
                    "GET /api/muse/accounts" -> """
                        {
                          "ok": true,
                          "enabled": true,
                          "transport": "browser-bridge",
                          "defaultRegion": "direct",
                          "regions": {
                            "direct": {"regionId":"direct","label":"Direct","ok":true,"mode":"direct","country":"PL","ip":"203.0.113.10"}
                          },
                          "summary": {
                            "total": 2, "enabled": 2, "healthy": 1, "tokenLimited": 0,
                            "loginRequired": 0, "awaitingApproval": 1, "vpnUnavailable": 0
                          },
                          "accounts": [
                            {
                              "name": "muse-7",
                              "email": "u7@example.com",
                              "vpnRegion": "direct",
                              "exchangeDir": "_akta_trans_exchange_muse-7",
                              "enabled": true,
                              "hasSession": true,
                              "state": "healthy",
                              "autoApproveDriveTools": true,
                              "googleDriveConnected": true,
                              "connectedApps": ["Dysk Google"],
                              "usage": {
                                "plan": "Plan bezpłatny",
                                "weeklyUsedPct": 6,
                                "weeklyResetsText": "24 gru",
                                "additionalUsedPct": 0,
                                "additionalRemainingText": "pozostało 4 mld tokenów",
                                "additionalNeverExpires": true
                              },
                              "lastReplyAt": "2026-12-17T17:50:00.000Z",
                              "lastReply": "Zakończono paczkę",
                              "sendCount": 3
                            }
                          ]
                        }
                    """.trimIndent()
                    "POST /api/muse/accounts" -> """{"ok":true,"account":{"name":"muse-9","enabled":true,"state":"login_required"}}"""
                    "PATCH /api/muse/accounts/muse-7" -> {
                        val buf = Buffer()
                        checkNotNull(req.body).writeTo(buf)
                        assertTrue(buf.readUtf8().contains("\"enabled\":false"))
                        """{"ok":true,"account":{"name":"muse-7","enabled":false,"state":"disabled"}}"""
                    }
                    "DELETE /api/muse/accounts/muse-9" -> """{"ok":true,"deleted":"muse-9"}"""
                    "POST /api/muse/accounts/muse-7/check" -> """{"ok":true,"probe":{"state":"healthy","googleDriveConnected":true,"usage":{"weeklyUsedPct":6}}}"""
                    "POST /api/muse/check-all" -> """{"ok":true,"total":2,"succeeded":2,"failed":0}"""
                    "POST /api/muse/accounts/muse-7/send" -> """{"ok":true,"account":"muse-7","state":"healthy","reply":"OK gotowe","latencyMs":1200}"""
                    "POST /api/muse/send" -> """{"ok":true,"account":"muse-7","state":"healthy","reply":"Auto OK","latencyMs":900}"""
                    "POST /api/muse/broadcast" -> """{"ok":true,"total":2,"succeeded":2,"failed":0}"""
                    "POST /api/muse/accounts/muse-7/token-limit" -> """{"ok":true,"account":{"name":"muse-7","state":"token_limited"}}"""
                    "POST /api/muse/accounts/muse-7/login-session" -> """{"ok":true,"account":"muse-7","sessionId":"sess-1","novncUrl":"http://100.87.39.48:6081/?token=abc","regionId":"direct"}"""
                    "POST /api/muse/accounts/muse-7/login-session/complete" -> """{"ok":true,"account":{"name":"muse-7","hasSession":true,"state":"healthy"}}"""
                    "POST /api/muse/accounts/muse-7/login-session/cancel" -> """{"ok":true}"""
                    else -> error("Unexpected request: $key")
                }
                Response.Builder()
                    .request(req)
                    .protocol(Protocol.HTTP_1_1)
                    .code(200)
                    .message("OK")
                    .body(payload.toResponseBody())
                    .build()
            }.build(),
        )
        val cfg = ServerConfig(
            profiles = listOf(ServerProfile("p1", "Prod", "https://lb.example.test", "admin-secret")),
            activeProfileId = "p1",
        )

        val fetched = api.fetchMuseAccounts(cfg)
        assertTrue(fetched.enabled)
        assertEquals("direct", fetched.defaultRegion)
        assertEquals(1, fetched.accounts.size)
        assertEquals(6, fetched.accounts.single().usage?.weeklyUsedPct)
        assertEquals(true, fetched.accounts.single().googleDriveConnected)

        val created = api.addMuseAccount(cfg, "muse-9", email = "m9@example.com", vpnRegion = "direct")
        assertTrue(created.ok)
        assertEquals("muse-9", created.account?.name)

        val updated = api.updateMuseAccount(cfg, "muse-7", enabled = false)
        assertTrue(updated.ok)
        assertFalse(updated.account?.enabled ?: true)

        val deleted = api.deleteMuseAccount(cfg, "muse-9")
        assertTrue(deleted.ok)
        assertEquals("muse-9", deleted.deleted)

        val checked = api.checkMuseAccount(cfg, "muse-7")
        assertTrue(checked.ok)
        assertEquals(true, checked.probe?.googleDriveConnected)

        val checkedAll = api.checkAllMuseAccounts(cfg)
        assertEquals(2, checkedAll.succeeded)

        val sentNamed = api.sendMuseMessage(cfg, "muse-7", "Test")
        assertTrue(sentNamed.ok)
        assertEquals("OK gotowe", sentNamed.displayReply)

        val sentAuto = api.sendMuseMessage(cfg, null, "Test auto")
        assertTrue(sentAuto.ok)
        assertEquals("Auto OK", sentAuto.displayReply)

        val bc = api.broadcastMuseMessage(cfg, "Check inbox")
        assertEquals(2, bc.succeeded)

        val limit = api.setMuseTokenLimit(cfg, "muse-7", "report", "manual")
        assertTrue(limit.ok)

        val login = api.startMuseLoginSession(cfg, "muse-7")
        assertTrue(login.ok)
        assertEquals("sess-1", login.sessionId)
        assertTrue(AgentLbApiClient.isSafeTailscaleNoVncUrl(login.novncUrl))

        assertTrue(api.completeMuseLoginSession(cfg, "muse-7", "sess-1").ok)
        assertTrue(api.cancelMuseLoginSession(cfg, "muse-7", "sess-1").ok)

        assertEquals(13, calls.size)
    }

    @Test
    fun validatesTailscaleAndLanNoVncUrlsStrictly() {
        assertTrue(AgentLbApiClient.isSafeTailscaleNoVncUrl("http://100.87.39.48:6081/?token=abc123"))
        assertTrue(AgentLbApiClient.isSafeTailscaleNoVncUrl("https://192.168.1.20:6081/?token=abc"))
        assertTrue(AgentLbApiClient.isSafeTailscaleNoVncUrl("http://10.0.0.5:6081/"))
        assertTrue(AgentLbApiClient.isSafeTailscaleNoVncUrl("http://172.16.0.4:6081/"))

        assertFalse(AgentLbApiClient.isSafeTailscaleNoVncUrl(null))
        assertFalse(AgentLbApiClient.isSafeTailscaleNoVncUrl(""))
        assertFalse(AgentLbApiClient.isSafeTailscaleNoVncUrl("https://evil.example.com/?token=abc"))
        assertFalse(AgentLbApiClient.isSafeTailscaleNoVncUrl("http://8.8.8.8:6081/?token=abc"))
        assertFalse(AgentLbApiClient.isSafeTailscaleNoVncUrl("http://100.128.0.1:6081/?token=abc"))
        assertFalse(AgentLbApiClient.isSafeTailscaleNoVncUrl("http://user:pass@100.87.39.48:6081/"))
        assertFalse(AgentLbApiClient.isSafeTailscaleNoVncUrl("javascript:alert(1)"))
        assertFalse(AgentLbApiClient.isSafeTailscaleNoVncUrl("http://100.87.39.48:6081/\nfoo"))
    }

    @Test
    fun inspectorPathAllowsGrokByokAndMuseProviders() {
        assertEquals(
            "/api/inspector/requests?limit=80&provider=grok",
            AgentLbApiClient.buildInspectorRequestsPath(provider = "grok"),
        )
        assertEquals(
            "/api/inspector/requests?limit=80&provider=byok",
            AgentLbApiClient.buildInspectorRequestsPath(provider = "byok"),
        )
        assertEquals(
            "/api/inspector/requests?limit=80&provider=muse",
            AgentLbApiClient.buildInspectorRequestsPath(provider = "muse"),
        )
    }

    @Test
    fun evaluatesMuseAndGrokAlertsAndBuildsWidgetMuseSummary() {
        val status = StatusResponse(
            accounts = listOf(
                PoolAccount(
                    id = "g1",
                    name = "grok-main",
                    provider = "grok",
                    status = "error",
                    unavailable = "auth",
                    lastError = AccountError(reason = "auth", status = 401, error = "Unauthorized"),
                ),
            ),
        )
        val muse = MuseAccountsResponse(
            enabled = true,
            accounts = listOf(
                MuseAccount(name = "muse-1", enabled = false, hasSession = false, state = "disabled"),
                MuseAccount(name = "muse-4", enabled = true, hasSession = true, state = "healthy"),
                MuseAccount(name = "muse-5", enabled = true, hasSession = true, state = "awaiting_approval", awaitingApproval = true, approvalPrompt = "Needs approval"),
                MuseAccount(name = "muse-6", enabled = true, hasSession = false, state = "login_required"),
                MuseAccount(name = "muse-7", enabled = true, hasSession = true, state = "token_limited", tokenLimitReason = "Weekly 100%"),
            ),
        )
        val serverAlerts = AlertsResponse(
            ok = true,
            firingCount = 1,
            alerts = listOf(
                ServerAlertRule(id = "muse_pool_exhausted", severity = "critical", firing = true, summary = "No healthy Muse"),
            ),
        )

        val alerts = FleetAlertEvaluator.evaluate(status, null, serverAlerts = serverAlerts, muse = muse)
        assertTrue(alerts.any { it.key == "pool:g1:auth" && it.title.startsWith("Grok:") })
        assertTrue(alerts.any { it.key == "muse:muse-5:awaiting_approval" && it.severity == AlertSeverity.WARNING })
        assertTrue(alerts.any { it.key == "muse:muse-6:login_required" && it.severity == AlertSeverity.CRITICAL })
        assertTrue(alerts.any { it.key == "muse:muse-7:token_limited" && it.severity == AlertSeverity.WARNING })
        assertTrue(alerts.any { it.key == "server:muse_pool_exhausted" && it.title.contains("Muse") })
        assertFalse(alerts.any { it.key.contains("muse-1") })

        val widget = AgentLbWidgetProvider.buildSnapshot(
            serverName = "Prod",
            status = status,
            agy = null,
            serverAlerts = serverAlerts,
            muse = muse,
        )
        assertEquals("1/4 OK", widget.museSummary)
        assertEquals(alerts.size, widget.alertCount)

        val widgetNoMuse = AgentLbWidgetProvider.buildSnapshot(
            serverName = "Prod",
            status = StatusResponse(),
            agy = null,
            muse = MuseAccountsResponse(enabled = false, accounts = emptyList()),
        )
        assertNull(widgetNoMuse.museSummary)
    }

    @Test
    fun formatsMuseBadgesAndRelativeReplyTime() {
        assertEquals("Wyłączone", museStateBadge(MuseAccount(name = "m1", enabled = false, state = "disabled")).first)
        assertEquals("Zalogowane", museStateBadge(MuseAccount(name = "m2", enabled = true, hasSession = true, state = "healthy")).first)
        assertEquals("Zatwierdzenie", museStateBadge(MuseAccount(name = "m3", enabled = true, hasSession = true, state = "awaiting_approval", awaitingApproval = true)).first)
        assertEquals("Limit tokenów", museStateBadge(MuseAccount(name = "m4", enabled = true, hasSession = true, state = "token_limited")).first)
        assertEquals("Wymaga logowania", museStateBadge(MuseAccount(name = "m5", enabled = true, hasSession = false, state = "login_required")).first)
        assertEquals("Zalogowane", museStateBadge(MuseAccount(name = "m6", enabled = true, hasSession = false, museCodeConnected = true, state = "healthy")).first)

        val nowMs = java.time.Instant.parse("2026-12-17T18:00:00Z").toEpochMilli()
        val rel5m = formatMuseRelativeTime("2026-12-17T17:55:00Z", nowMs)
        assertNotNull(rel5m)
        assertTrue(rel5m!!.contains("5 min temu"))
        assertNull(formatMuseRelativeTime(null, nowMs))
        assertNull(formatMuseRelativeTime("invalid-date", nowMs))
    }

    @Test
    fun supportsMuseV18OauthPasswordRevealRenameImportAndAutoApprove() = runTest {
        val calls = mutableListOf<String>()
        val api = AgentLbApiClient(
            OkHttpClient.Builder().addInterceptor { chain ->
                val req = chain.request()
                val key = "${req.method} ${req.url.encodedPath}"
                calls += key
                val payload = when (key) {
                    "POST /api/muse/accounts/jan.kowalski%2B1%40gmail.com/oauth/start" -> """
                        {"ok":true,"account":"jan.kowalski+1@gmail.com","flowId":"f1","userCode":"ABCD-EFGH","verificationUri":"https://auth.meta.com/oauth/device/","verificationUriComplete":"https://auth.meta.com/oauth/device/?code=ABCD-EFGH","intervalSec":5}
                    """.trimIndent()
                    "POST /api/muse/accounts/jan.kowalski%2B1%40gmail.com/oauth/poll" -> """
                        {"ok":true,"status":"authorized","minted":true,"models":["muse-spark-1.3","muse-wonder-1.0"],"account":{"name":"jan.kowalski+1@gmail.com","museCodeConnected":true,"state":"healthy"}}
                    """.trimIndent()
                    "POST /api/muse/accounts/jan.kowalski%2B1%40gmail.com/oauth/refresh" -> """
                        {"ok":true,"modelsOk":true,"models":["muse-spark-1.3"]}
                    """.trimIndent()
                    "POST /api/muse/accounts/jan.kowalski%2B1%40gmail.com/oauth/cancel" -> """{"ok":true}"""
                    "POST /api/muse/accounts/jan.kowalski%2B1%40gmail.com/password/reveal" -> """
                        {"ok":true,"account":"jan.kowalski+1@gmail.com","password":"Secret!Pass"}
                    """.trimIndent()
                    "PATCH /api/muse/accounts/muse-1" -> {
                        val buf = Buffer()
                        checkNotNull(req.body).writeTo(buf)
                        val bodyStr = buf.readUtf8()
                        assertTrue(bodyStr.contains("\"newName\":\"jan.kowalski+1@gmail.com\""))
                        assertTrue(bodyStr.contains("\"password\":\"Secret!Pass\""))
                        """{"ok":true,"renamedFrom":"muse-1","account":{"name":"jan.kowalski+1@gmail.com","email":"jan.kowalski+1@gmail.com","hasPassword":true,"state":"healthy"}}"""
                    }
                    "POST /api/muse/accounts/jan.kowalski%2B1%40gmail.com/import-session" -> """
                        {"ok":true,"imported":{"cookieCount":4,"museCookieCount":3,"strippedOtherDomains":1},"account":{"name":"jan.kowalski+1@gmail.com","hasSession":true,"state":"healthy"}}
                    """.trimIndent()
                    "POST /api/muse/accounts/jan.kowalski%2B1%40gmail.com/check" -> {
                        val buf = Buffer()
                        checkNotNull(req.body).writeTo(buf)
                        assertTrue(buf.readUtf8().contains("\"autoApprove\":true"))
                        """{"ok":true,"probe":{"state":"healthy","googleDriveConnected":true}}"""
                    }
                    else -> error("Unexpected request: $key")
                }
                Response.Builder()
                    .request(req)
                    .protocol(Protocol.HTTP_1_1)
                    .code(200)
                    .message("OK")
                    .body(payload.toResponseBody())
                    .build()
            }.build(),
        )
        val cfg = ServerConfig(
            profiles = listOf(ServerProfile("p1", "Prod", "https://lb.example.test", "admin-secret")),
            activeProfileId = "p1",
        )
        val emailName = "jan.kowalski+1@gmail.com"

        val renamed = api.updateMuseAccount(cfg, "muse-1", newName = emailName, password = "Secret!Pass")
        assertTrue(renamed.ok)
        assertEquals(emailName, renamed.account?.name)
        assertEquals(true, renamed.account?.hasPassword)

        val revealed = api.revealMusePassword(cfg, emailName)
        assertTrue(revealed.ok)
        assertEquals("Secret!Pass", revealed.password)

        val oauthStart = api.startMuseOauth(cfg, emailName)
        assertTrue(oauthStart.ok)
        assertEquals("ABCD-EFGH", oauthStart.userCode)
        assertTrue(AgentLbApiClient.isSafeMetaOAuthUrl(oauthStart.verificationUriComplete))

        val oauthPoll = api.pollMuseOauth(cfg, emailName, "f1")
        assertEquals("authorized", oauthPoll.status)
        assertEquals(2, oauthPoll.models.size)

        assertTrue(api.refreshMuseOauth(cfg, emailName).ok)
        assertTrue(api.cancelMuseOauth(cfg, emailName, "f1").ok)

        val imp = api.importMuseSession(cfg, emailName, """[{"name":"hatch_sess","value":"v","domain":".muse.ai"}]""")
        assertTrue(imp.ok)
        assertEquals(4, imp.imported?.cookieCount)

        val chk = api.checkMuseAccount(cfg, emailName, autoApprove = true)
        assertTrue(chk.ok)
        assertEquals(8, calls.size)

        // Strict Meta OAuth URL checks
        assertTrue(AgentLbApiClient.isSafeMetaOAuthUrl("https://auth.meta.com/oauth/device/?code=ABCD-EFGH"))
        assertFalse(AgentLbApiClient.isSafeMetaOAuthUrl("http://auth.meta.com/oauth/device/"))
        assertFalse(AgentLbApiClient.isSafeMetaOAuthUrl("https://evil.example/oauth/device/"))
        assertFalse(AgentLbApiClient.isSafeMetaOAuthUrl("https://user:pass@auth.meta.com/oauth/device/"))
        assertFalse(AgentLbApiClient.isSafeMetaOAuthUrl("https://auth.meta.com:8443/oauth/device/"))
        assertFalse(AgentLbApiClient.isSafeMetaOAuthUrl("https://auth.meta.com/../evil"))

        // OAuth-only healthy account triggers zero login_required alerts and counts healthy in widget
        val oauthOnlyMuse = MuseAccountsResponse(
            enabled = true,
            accounts = listOf(MuseAccount(name = emailName, enabled = true, hasSession = false, museCodeConnected = true, state = "healthy")),
        )
        val oauthAlerts = FleetAlertEvaluator.evaluate(StatusResponse(), null, muse = oauthOnlyMuse)
        assertTrue(oauthAlerts.isEmpty())
        val snap = AgentLbWidgetProvider.buildSnapshot("Prod", StatusResponse(), null, muse = oauthOnlyMuse)
        assertEquals("1/1 OK", snap.museSummary)
    }

    @Test
    fun supportsMuseV19DriveCheckRenewHelpersAndBusyLock() = runTest {
        val calls = mutableListOf<String>()
        val api = AgentLbApiClient(
            OkHttpClient.Builder().addInterceptor { chain ->
                val req = chain.request()
                val key = "${req.method} ${req.url.encodedPath}"
                calls += key
                when (key) {
                    "GET /api/muse/accounts" -> Response.Builder()
                        .request(req)
                        .protocol(Protocol.HTTP_1_1)
                        .code(200)
                        .message("OK")
                        .body(
                            """
                            {
                              "ok": true,
                              "enabled": true,
                              "bridgeBusy": true,
                              "bridgeBusyOp": "check-drive",
                              "bridgeBusyAccount": "muse-10",
                              "bridgeBusySource": "client-key",
                              "bridgeManualQueued": true,
                              "accounts": [
                                {
                                  "name": "muse-10",
                                  "email": "u10@tuan89.site",
                                  "enabled": true,
                                  "hasSession": true,
                                  "state": "healthy",
                                  "googleDriveConnected": true,
                                  "googleDriveEmail": "drive10@gmail.com",
                                  "vmAuthExpiresAt": "2026-12-31T20:00:00.000Z",
                                  "vmAuthExpiringSoon": false,
                                  "tokenLimitResetDatePassed": true,
                                  "usage": {"weeklyUsedPct": 100, "resetDatePassed": true},
                                  "lastUsageCheck": {"at": "2026-12-30T10:00:00.000Z", "result": "no_reading", "automatic": true}
                                },
                                {
                                  "name": "muse-2",
                                  "email": "u2@wapium.com",
                                  "enabled": true,
                                  "hasSession": false,
                                  "hasPassword": true,
                                  "state": "login_required"
                                }
                              ]
                            }
                            """.trimIndent().toResponseBody(),
                        )
                        .build()
                    "POST /api/muse/accounts/muse-10/check-drive" -> Response.Builder()
                        .request(req)
                        .protocol(Protocol.HTTP_1_1)
                        .code(200)
                        .message("OK")
                        .body("""{"ok":true,"driveCheck":{"connected":true,"email":"drive10@gmail.com"}}""".toResponseBody())
                        .build()
                    "POST /api/muse/accounts/muse-2/renew" -> Response.Builder()
                        .request(req)
                        .protocol(Protocol.HTTP_1_1)
                        .code(200)
                        .message("OK")
                        .body("""{"ok":true,"renewed":true,"state":"healthy"}""".toResponseBody())
                        .build()
                    "POST /api/muse/renew-expired" -> Response.Builder()
                        .request(req)
                        .protocol(Protocol.HTTP_1_1)
                        .code(202)
                        .message("Accepted")
                        .body("""{"ok":true,"started":true,"async":true,"total":1}""".toResponseBody())
                        .build()
                    "POST /api/muse/accounts/muse-10/check" -> Response.Builder()
                        .request(req)
                        .protocol(Protocol.HTTP_1_1)
                        .code(409)
                        .message("Conflict")
                        .body("""{"ok":false,"error":"muse_bridge_busy","busyOp":"check-drive","busyAccount":"muse-10"}""".toResponseBody())
                        .build()
                    "POST /api/muse/accounts/muse-404/renew" -> Response.Builder()
                        .request(req)
                        .protocol(Protocol.HTTP_1_1)
                        .code(404)
                        .message("Not Found")
                        .body("""{"ok":false,"error":"unknown muse endpoint"}""".toResponseBody())
                        .build()
                    else -> error("Unexpected request: $key")
                }
            }.build(),
        )
        val cfg = ServerConfig(
            profiles = listOf(ServerProfile("p1", "Prod", "https://lb.example.test", "admin-secret")),
            activeProfileId = "p1",
        )

        val fetched = api.fetchMuseAccounts(cfg)
        assertTrue(fetched.bridgeBusy)
        assertEquals("⏳ Sprawdzanie GD: #10 (akta-trans · czeka ręczne)", formatMuseBusyPill(fetched))

        val sorted = sortMuseAccounts(fetched.accounts)
        assertEquals(listOf("muse-2", "muse-10"), sorted.map { it.name })
        assertEquals("#2", formatMuseDisplayName(sorted[0]))
        assertEquals("#10", formatMuseDisplayName(sorted[1]))
        assertEquals("drive10@gmail.com", sorted[1].googleDriveEmail)
        assertTrue(sorted[1].usage?.resetDatePassed == true)
        assertTrue(sorted[1].tokenLimitResetDatePassed)

        val usageCheckLine = formatMuseUsageCheckLine(sorted[1].lastUsageCheck)
        assertNotNull(usageCheckLine)
        assertTrue(usageCheckLine!!.second)
        assertTrue(usageCheckLine.first.contains("brak odczytu"))

        // Only muse-2 (wapium + password + login_required) is due for renew
        assertEquals(1, countMuseRenewCandidates(fetched))

        // Cookieless VM fresh check suppresses false vmAuthExpiringSoon warning within 42h
        val nowMs = java.time.Instant.parse("2026-12-30T12:00:00Z").toEpochMilli()
        val cookielessFresh = MuseAccount(
            name = "muse-5",
            email = "u5@tuan89.site",
            enabled = true,
            hasSession = true,
            vmAuthExpiresAt = null,
            vmAuthExpiringSoon = true,
            state = "healthy",
            lastUsageCheck = MuseUsageCheck(at = "2026-12-30T10:00:00Z", result = "read", automatic = true),
        )
        assertTrue(hasFreshCookielessVmCheck(cookielessFresh, nowMs))
        assertEquals(0, countMuseRenewCandidates(MuseAccountsResponse(enabled = true, accounts = listOf(cookielessFresh)), nowMs))

        val drive = api.checkMuseDrive(cfg, "muse-10")
        assertTrue(drive.ok)
        assertEquals("drive10@gmail.com", drive.driveCheck?.email)

        val renewed = api.renewMuseAccount(cfg, "muse-2")
        assertTrue(renewed.ok)
        assertTrue(renewed.renewed)

        val batch = api.renewExpiredMuseAccounts(cfg, async = true)
        assertTrue(batch.ok)
        assertTrue(batch.started)
        assertEquals(1, batch.total)

        val busyErr = runCatching { api.checkMuseAccount(cfg, "muse-10") }.exceptionOrNull() as? AgentLbApiException
        assertNotNull(busyErr)
        assertEquals(409, busyErr!!.httpStatus)
        assertTrue(busyErr.message.contains("Mostek Muse jest zajęty"))
        assertTrue(busyErr.message.contains("muse-10"))

        val unsupportedRenewErr = runCatching { api.renewMuseAccount(cfg, "muse-404") }.exceptionOrNull() as? AgentLbApiException
        assertNotNull(unsupportedRenewErr)
        assertEquals(404, unsupportedRenewErr!!.httpStatus)
        assertTrue(unsupportedRenewErr.message.contains("nie obsługuje jeszcze automatycznego odnawiania"))

        assertEquals(6, calls.size)
    }
}
